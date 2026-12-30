import { chmodSync, copyFileSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BackupRestore, BackupRun, BackupStatus } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { isRecord, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { createSyncedDiskCapture } from '../../core/capture/create-synced-disk-capture';
import type { Files, Hold, Holder } from '../../core/files/types';
import type { Transactions } from '../../core/tables/create-transactions';
import { isRefused } from '../../core/tables/refused';
import type { FilesID, ImpID } from '../../core/tables/types';
import type { HeldRecord } from '../../core/turns/types';
import type { BackupConfig } from '../../features/backups/backup-config';
import type { BackupManifest } from '../../features/backups/backup-manifest';
import {
  createBackupState,
  readBackupDiskRevision,
  readLastBackupAt,
  writeBackupSuccess,
} from '../../features/backups/create-backup-state';
import { readBackupManifest, readDatabaseCopy } from '../../features/backups/read-database-copy';
import type { BackupDiskCopy } from '../../features/backups/read-database-copy';
import { createRestic, isResticLocked } from '../../features/backups/restic';
import type { Restic } from '../../features/backups/restic';
import type { ImageService } from '../../imps/images/image-service';
import type { Imps } from '../../imps/imps/imp-service';
import type { NetworkService } from '../../network/networks/network-service';
import type { ImpDatabase, OpenImpDatabase } from '../../platform/db/open-database';
import type { LiveGuard } from '../../platform/db/types';
import { readDatabaseBytes, removePartialCopy } from '../../platform/db/write-database-copy';
import { NOT_BACKED_UP_REASON } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { buildBackoffMs } from '../../platform/process/build-backoff-ms';
import type { CommandRunner } from '../../platform/process/command-runner';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../platform/process/keyed-mutex';
import type { TokenStore } from '../../services/access/auth/token-store';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { BACKUP_TREE, buildBackupPaths } from '../../vm/storage/build-imp-paths';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { StorageGate } from '../../vm/storage/storage-gate';
import type { ImpGrants } from '../imp-grants';
import { runRestore } from './run-restore';
import type { RestoreInput } from './run-restore';

const DAY_MS = 24 * 60 * 60 * 1000;
const DATABASE_COPY_FILE = 'db.sqlite';

// A prune holds restic's exclusive lock, so it runs once a day; a check reads
// packs back from the bucket, so it runs once a week and a part at a time.
const PRUNE_EVERY_MS = DAY_MS;
const CHECK_EVERY_MS = 7 * DAY_MS;
const CHECK_SUBSET = '5%';

// Six ticks of 5 minutes outlast restic's 30 minutes, after which a lock left
// behind is stale and unlock removes it.
const PRUNE_LOCK_TRIES = 6;
const RETRY_FIRST_MS = 5 * 60 * 1000;
const BUSY_REASON = 'busy with another job';

interface DiskCopy extends BackupDiskCopy {
  readonly id: FilesID;
  readonly key: string;
  readonly revision: number | null;
}

interface RunSuccess {
  committed: boolean;
}

export interface BackupService {
  // `guard` runs once the backup mutex is held, before its first repository work
  readonly runBackup: (guard?: LiveGuard) => Promise<BackupRun>;
  readonly readStatus: () => Promise<BackupStatus>;
  readonly restoreBackup: (input: RestoreInput, guard?: LiveGuard) => Promise<BackupRestore>;
  readonly checkBackups: (subset?: string, guard?: LiveGuard) => Promise<void>;
  readonly runScheduled: () => Promise<void>;
}

export interface BackupServiceDeps {
  readonly dataDir: string;
  readonly backup: BackupConfig;
  readonly db: ImpDatabase;
  readonly openDatabase: OpenImpDatabase;
  readonly imps: Pick<
    Imps,
    'createImp' | 'destroyImp' | 'destroyImpId' | 'tryWithImp' | 'requireFreeName' | 'readCpuHost'
  >;
  readonly grants: Pick<ImpGrants, 'addGrant'>;
  readonly tokens: Pick<TokenStore, 'createRestored'>;
  readonly networks: Pick<NetworkService, 'writeMissingNetworks' | 'removeEmptyNetworks'>;
  readonly storage: StorageBackend;
  readonly artifacts: Pick<ArtifactService, 'createArtifact' | 'holdArtifact'>;
  readonly images: Pick<ImageService, 'resolveImage'>;
  readonly restic?: Restic;
  readonly runCommand: CommandRunner;
  readonly captureDisk: ReturnType<typeof createSyncedDiskCapture>;
  readonly files: Pick<Files, 'listFiles' | 'holdFiles' | 'dropFiles'>;
  readonly transactions: Pick<Transactions, 'transact' | 'read' | 'write'>;
  readonly runHold: Hold;
  readonly keptHolder: Holder;
  readonly now: () => number;
  readonly storageGate: StorageGate;
  readonly diskBudget: Pick<DiskBudget, 'requireRoom' | 'withRoom'>;
}

export function buildBackupsOffError(): ImpdError<'PRECONDITION_FAILED'> {
  return new ImpdError('PRECONDITION_FAILED', {
    message:
      'backups are off: set IMP_BACKUP_REPOSITORY (docs/guides/backups.md#set-up-and-check-a-backup)',
  });
}

export function createBackupService(deps: BackupServiceDeps): BackupService {
  const now = deps.now;
  const readDate = () => new Date(now());
  const storage = deps.storage;
  const paths = buildBackupPaths(deps.dataDir);

  // a run that a crash cut short can leave the copy it was scrubbing
  removePartialCopy(join(paths.directoryPath, DATABASE_COPY_FILE));

  const restic =
    deps.restic ??
    createRestic({
      config: deps.backup,
      cacheDir: paths.cache,
      runCommand: deps.runCommand,
      ignoresChangeTime: storage.kind === 'xfs',
    });

  const stateFile = createBackupState(paths);
  const diskBudget = deps.diskBudget;
  const mutex = buildKeyedMutex();
  const runExclusive = <T>(task: () => Promise<T>) => mutex.runExclusive('backup', task);
  const retry = { failures: 0, lastFailureAt: 0, pruneLocks: 0 };

  const probeRunDue = async (): Promise<boolean> => {
    const at = now();
    const intervalMs = deps.backup.intervalS * 1000;

    if (retry.failures > 0) {
      const waitMs = buildBackoffMs(retry.failures, { baseMs: RETRY_FIRST_MS, capMs: intervalMs });

      return at - retry.lastFailureAt >= waitMs;
    }

    const lastRunAt = await readLastBackupAt(deps.db, stateFile);

    return at - (lastRunAt?.getTime() ?? 0) >= intervalMs;
  };

  const restoreDeps = { ...deps, restic, paths, state: stateFile, now: readDate };

  const readKept = async (imp: HeldRecord, revision: number | null): Promise<DiskCopy | null> => {
    if (revision === null) {
      return null;
    }

    const result = await deps.transactions.transact(async (trx) => {
      const [saved] = await deps.files.listFiles(
        {
          kind: 'backup',
          origin: toTagged<ImpID>(imp.id),
          holder: deps.keptHolder,
          label: imp.id,
        },
        trx,
      );

      if (saved === undefined || saved.isMissing) {
        return null;
      }

      const row = await deps.transactions
        .read(trx)
        .selectFrom('artifacts')
        .select(['storage_key', 'meta'])
        .where('id', '=', saved.id)
        .executeTakeFirstOrThrow();

      const meta: unknown = row.meta === null ? null : JSON.parse(row.meta);

      if (!isRecord(meta) || meta['backupDiskRevision'] !== revision) {
        return null;
      }

      const refused = await deps.files.holdFiles(trx, saved.id, deps.runHold);

      return refused === null
        ? {
            id: saved.id,
            key: row.storage_key,
            state: imp.state,
            needsNewIdentity: saved.wasPending,
            synced: imp.state === 'stopped',
            revision,
          }
        : null;
    });

    invariant(!isRefused(result));

    return result;
  };

  const createCopy = async (imp: HeldRecord): Promise<DiskCopy> => {
    const canKeep = imp.state !== 'running' && imp.vmId === null;
    const revision = canKeep ? await readBackupDiskRevision(deps.db, imp.id) : null;

    const kept = await readKept(imp, revision);

    if (kept !== null) {
      return kept;
    }

    const id = toTagged<FilesID>(`bk-${Bun.randomUUIDv7()}`);

    const disk = await deps.captureDisk(imp, {
      id,
      kind: 'backup',
      disk: 'best-effort',
      holds: [{ holder: deps.runHold.holder, label: null }],
      principal: 'impd',
      onWarning: (phase, error) => {
        const message =
          phase === 'freeze'
            ? 'no freeze, copied unsynced: {error}'
            : 'thaw failed (the agent thaws on its own): {error}';

        getImpdLogger('backup')
          .with({ imp: imp.name })
          .warning(message, {
            error: getErrorMessage(error),
          });
      },
    });

    return {
      id,
      key: disk.storageKey,
      state: imp.state,
      needsNewIdentity: disk.wasPending,
      synced: disk.isSynced,
      revision,
    };
  };

  const holdSources = async (ids: readonly string[]) => {
    const available = await deps.transactions.transact(async (trx) => {
      const held = new Set<string>();

      for (const id of new Set(ids)) {
        if ((await deps.files.holdFiles(trx, toTagged<FilesID>(id), deps.runHold)) === null) {
          held.add(id);
        }
      }

      return held;
    });

    invariant(!isRefused(available));

    return available;
  };

  const runBackup = async (guard?: LiveGuard): Promise<BackupRun> => {
    await diskBudget.requireRoom(0);

    await guard?.();

    const success: RunSuccess = { committed: false };

    try {
      return await runHeldBackup(success);
    } finally {
      if (!success.committed) {
        await deps.transactions.transact((trx) => deps.files.dropFiles(trx, deps.runHold));
      }
    }
  };

  const runHeldBackup = async (success: RunSuccess): Promise<BackupRun> => {
    const started = performance.now();
    const runId = Bun.randomUUIDv7();

    await restic.setupRepository();

    // A lock a crashed prune left would block the run.
    await restic.unlock();

    const copyPath = join(paths.directoryPath, DATABASE_COPY_FILE);

    const databaseBytes = await readDatabaseBytes(deps.db);

    // SQLite can keep the copied database, a rewrite, and a rollback journal during the scrub.
    const copy = await diskBudget.withRoom(3 * databaseBytes, () =>
      readDatabaseCopy(deps.db, copyPath, deps.now),
    );

    const available = await holdSources(copy.images.map((image) => image.id));

    const copies = new Map<string, DiskCopy>();

    const skipped: { name: string; reason: string }[] = [];

    const excluded = copy.imps
      .filter((imp) => imp.backup === 0)
      .map((imp) => ({
        id: imp.id,
        project: imp.project,
        name: imp.name,
        reason: NOT_BACKED_UP_REASON,
      }));

    for (const imp of copy.imps) {
      if (imp.backup === 0) {
        continue;
      }

      if (imp.state === 'creating') {
        skipped.push({ name: imp.name, reason: 'being created' });
        continue;
      }

      try {
        const made = await deps.imps.tryWithImp(imp.id, async (locked) => {
          if (locked === undefined) {
            throw new Error('removed since the database copy');
          }

          const ids = copy.checkpoints
            .filter((checkpoint) => checkpoint.impId === imp.id)
            .map((checkpoint) => checkpoint.id);

          const checkpoints = await holdSources(ids);

          for (const id of checkpoints) {
            available.add(id);
          }

          return createCopy(locked);
        });

        if (!made.ran) {
          skipped.push({ name: imp.name, reason: BUSY_REASON });

          getImpdLogger('backup').with({ imp: imp.name }).info('left out: {reason}', {
            reason: BUSY_REASON,
          });

          continue;
        }

        copies.set(imp.id, made.value);
      } catch (error) {
        skipped.push({ name: imp.name, reason: getErrorMessage(error) });

        getImpdLogger('backup')
          .with({ imp: imp.name })
          .warning('left out: {error}', { error: getErrorMessage(error) });
      }
    }

    const tree = await storage.openBackupTree({
      imps: [...copies].map(([id, disk]) => ({
        impId: id,
        key: disk.key,
        checkpoints: copy.checkpoints
          .filter((checkpoint) => checkpoint.impId === id && available.has(checkpoint.id))
          .map((checkpoint) => ({ id: checkpoint.id, key: checkpoint.key })),
      })),
      images: copy.images
        .filter((image) => available.has(image.id))
        .map((image) => ({ digest: image.digest, key: image.key })),
    });

    const upload = async () => {
      try {
        for (const imp of copy.imps) {
          if (copies.has(imp.id) && !tree.impIds.has(imp.id)) {
            skipped.push({ name: imp.name, reason: 'captured disk is missing' });
          }
        }

        const database = deps.backup.database
          ? { file: BACKUP_TREE.database, sizeBytes: statSync(copyPath).size }
          : null;

        const manifest: BackupManifest = readBackupManifest({
          runId,
          copy,
          copies,
          tree,
          excluded,
          database,
          createdAt: readDate(),
          treePath: paths.tree,
        });

        mkdirSync(paths.tree, { recursive: true });

        await writeTreeDatabase(copyPath, database);

        writeFileSync(join(paths.tree, BACKUP_TREE.manifest), JSON.stringify(manifest, null, 2));

        const names = manifest.imps.map((imp) => imp.name);

        const summary = await restic.backup(paths.tree, [
          `run=${runId}`,
          ...names.map((name) => `imp=${name}`),
          ...excluded.map((imp) => `excluded=${imp.name}`),
        ]);

        return { names, summary };
      } finally {
        await tree.close().catch((error: unknown) => {
          getImpdLogger('backup').warning('could not close the backup tree: {error}', {
            error: getErrorMessage(error),
          });
        });
      }
    };

    const uploaded = await upload();

    await writeBackupSuccess(deps, {
      snapshotID: uploaded.summary.snapshotId,
      finishedAtMs: now(),
      archived: tree.impIds,
      copies,
    });

    success.committed = true;
    retry.failures = 0;

    const report: Omit<BackupRun, 'durationMs'> = {
      snapshotId: uploaded.summary.snapshotId,
      imps: uploaded.names,
      skipped,
      excluded: excluded.map((imp) => ({ name: imp.name, reason: imp.reason })),
      dataAddedBytes: uploaded.summary.dataAddedBytes,
    };

    // A backup of a half-restored host can push out the one that its restore still reads.
    try {
      if (deps.backup.forget && stateFile.readState().openRestore === null) {
        await restic.forget(deps.backup.keep);
      } else if (deps.backup.forget) {
        getImpdLogger('backup').warning(
          'kept every backup: a restore of every imp is unfinished; run it again to finish it, or give up on the imps it could not restore with impz backups restore --all --merge --at {now}',
          { now: readDate().toISOString() },
        );
      }
    } catch (error) {
      getImpdLogger('backup').warning('FORGET FAILED: {error}', { error: getErrorMessage(error) });

      report.warning = 'Could not apply backup retention. See the daemon log for details.';
    }

    return { ...report, durationMs: Math.round(performance.now() - started) };
  };

  const writeTreeDatabase = async (
    copyPath: string,
    database: BackupManifest['database'],
  ): Promise<void> => {
    rmSync(join(paths.tree, dirname(BACKUP_TREE.database)), { recursive: true, force: true });

    if (database === null) {
      return;
    }

    const target = join(paths.tree, database.file);

    await diskBudget.withRoom(database.sizeBytes, () => {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      copyFileSync(copyPath, target);
      chmodSync(target, 0o600);

      return Promise.resolve();
    });
  };

  const runCheck = async (subset: string): Promise<void> => {
    stateFile.readState();

    await restic.unlock();

    try {
      await restic.check(subset);

      stateFile.writeState({ lastCheckAt: readDate(), lastCheckError: null });
    } catch (error) {
      const message = getErrorMessage(error);

      stateFile.writeState({ lastCheckAt: readDate(), lastCheckError: message });

      getImpdLogger('backup').error('CHECK FAILED, the repository may be damaged: {message}', {
        message,
      });

      throw error;
    }
  };

  const runPrune = async (): Promise<void> => {
    try {
      stateFile.readState();

      await restic.unlock();
      await restic.prune();

      retry.pruneLocks = 0;

      stateFile.writeState({ lastPruneAt: readDate() });
    } catch (error) {
      retry.pruneLocks = isResticLocked(error) ? retry.pruneLocks + 1 : 0;

      getImpdLogger('backup').error('PRUNE FAILED: {error}', { error: getErrorMessage(error) });
    }
  };

  const runMaintenance = async (): Promise<void> => {
    const state = stateFile.readState({ allowUnreadable: true });
    const at = now();

    if (deps.backup.forget && at - (state.lastPruneAt?.getTime() ?? 0) >= PRUNE_EVERY_MS) {
      retry.pruneLocks = 0;

      await runPrune();
    }

    if (at - (state.lastCheckAt?.getTime() ?? 0) >= CHECK_EVERY_MS) {
      await runCheck(CHECK_SUBSET).catch(() => {});
    }
  };

  return {
    runBackup: (guard) => runExclusive(() => runBackup(guard)),

    readStatus: async () => {
      const points = await restic.listSnapshots();

      const state = stateFile.readState({ allowUnreadable: true });

      return {
        points: points.map((point) => ({
          id: point.id,
          time: point.time,
          imps: point.tags.filter((tag) => tag.startsWith('imp=')).map((tag) => tag.slice(4)),
        })),
        lastRunAt: await readLastBackupAt(deps.db, stateFile),
        lastPruneAt: state.lastPruneAt,
        lastCheck:
          state.lastCheckAt === null
            ? null
            : {
                at: state.lastCheckAt,
                ...(state.lastCheckError !== null && { error: state.lastCheckError }),
              },
      };
    },

    restoreBackup: (input, guard) =>
      runExclusive(async () => {
        await guard?.();

        return runRestore(restoreDeps, input);
      }),

    checkBackups: (subset, guard) =>
      runExclusive(async () => {
        await guard?.();

        return runCheck(subset ?? CHECK_SUBSET);
      }),

    runScheduled: () =>
      runExclusive(async () => {
        if (!(await probeRunDue())) {
          if (retry.pruneLocks > 0 && retry.pruneLocks < PRUNE_LOCK_TRIES) {
            await runPrune();
          }

          return;
        }

        try {
          const run = await runBackup().catch((error: unknown) => {
            retry.failures += 1;
            retry.lastFailureAt = now();
            throw error;
          });

          const skipped = run.skipped.length > 0 ? `, ${String(run.skipped.length)} left out` : '';

          getImpdLogger('backup').info(
            '{snapshotId}: {length} imps{skipped}, {dataAddedBytes} bytes added in {durationMs}ms',
            {
              snapshotId: run.snapshotId,
              length: String(run.imps.length),
              skipped,
              dataAddedBytes: String(run.dataAddedBytes),
              durationMs: String(run.durationMs),
            },
          );
        } finally {
          await runMaintenance();
        }
      }),
  };
}
