import { mkdirSync } from 'node:fs';
import type { BackupRestore, BackupRun, BackupStatus } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { isRecord, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { createSyncedDiskCapture } from '../../core/capture/create-synced-disk-capture';
import type { Files, Hold, Holder } from '../../core/files/types';
import type { Transactions } from '../../core/tables/create-transactions';
import { isRefused } from '../../core/tables/refused';
import type { FilesID, ImpID, Trx } from '../../core/tables/types';
import type { HeldRecord } from '../../core/turns/types';
import type { BackupConfig } from '../../features/backups/backup-config';
import type { BackupManifest } from '../../features/backups/backup-manifest';
import { collectBackupImages } from '../../features/backups/collect-backup-images';
import {
  createBackupState,
  readBackupDiskRevision,
  readLastBackupAt,
  writeBackupSuccess,
} from '../../features/backups/create-backup-state';
import { createTreeFiles } from '../../features/backups/create-tree-files';
import { readAccessParts } from '../../features/backups/read-access-parts';
import { readBackupImp } from '../../features/backups/read-backup-imp';
import { readBackupManifest } from '../../features/backups/read-backup-manifest';
import type { ArchivedImp, CapturedDisk } from '../../features/backups/read-backup-manifest';
import { createRestic, isResticLocked } from '../../features/backups/restic';
import type { Restic } from '../../features/backups/restic';
import type { BackupGrants, RestoredImpDeps } from '../../features/backups/types';
import type { Imps } from '../../imps/imps/imp-service';
import type { NetworkService } from '../../network/networks/network-service';
import { listImages } from '../../platform/db/create-image';
import type { ImageRecord } from '../../platform/db/create-image';
import { listImps } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase, OpenImpDatabase } from '../../platform/db/open-database';
import type { LiveGuard } from '../../platform/db/types';
import { NOT_BACKED_UP_REASON } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { buildBackoffMs } from '../../platform/process/build-backoff-ms';
import type { CommandRunner } from '../../platform/process/command-runner';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../platform/process/keyed-mutex';
import type { TokenStore } from '../../services/access/auth/token-store';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { buildBackupPaths } from '../../vm/storage/build-imp-paths';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { runRestore } from './run-restore';
import type { RestoreInput } from './run-restore';

const DAY_MS = 24 * 60 * 60 * 1000;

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

interface DiskCopy extends CapturedDisk {
  readonly id: FilesID;
  readonly key: string;
  readonly revision: number | null;
}

interface HeldImp extends ArchivedImp {
  readonly disk: DiskCopy;

  // the files of its checkpoints and its image that the run holds
  readonly held: ReadonlySet<string>;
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
  readonly imps: Pick<Imps, 'tryWithImp' | 'toApi' | 'requireFreeName' | 'readCpuHost'>;
  readonly requireCreatable: RestoredImpDeps['requireCreatable'];
  readonly runCreate: RestoredImpDeps['runCreate'];
  readonly grants: BackupGrants;
  readonly tokens: Pick<TokenStore, 'createRestored'>;
  readonly networks: Pick<NetworkService, 'writeMissingNetworks' | 'removeEmptyNetworks'>;
  readonly storage: StorageBackend;
  readonly artifacts: Pick<ArtifactService, 'createArtifact' | 'holdArtifact'>;
  readonly restic?: Restic;
  readonly runCommand: CommandRunner;
  readonly captureDisk: ReturnType<typeof createSyncedDiskCapture>;
  readonly files: Pick<Files, 'createFiles' | 'listFiles' | 'holdFiles' | 'dropFiles'>;
  readonly transactions: Pick<Transactions, 'transact' | 'read' | 'write'>;
  readonly runHold: Hold;
  readonly restoreHold: Hold;
  readonly keptHolder: Holder;
  readonly now: () => number;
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

  const treeFiles = createTreeFiles({
    db: deps.db,
    paths,
    now,
    withRoom: (bytes, work) => diskBudget.withRoom(bytes, work),
  });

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
            isSynced: imp.state === 'stopped',
            createdAtMs: saved.createdAtMs,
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
      isSynced: disk.isSynced,
      createdAtMs: now(),
      revision,
    };
  };

  // Keeps files until the upload has ended, and returns the IDs of those that are still here.
  const holdSources = async (trx: Trx, ids: readonly string[]): Promise<Set<string>> => {
    const held = new Set<string>();

    for (const id of new Set(ids)) {
      if ((await deps.files.holdFiles(trx, toTagged<FilesID>(id), deps.runHold)) === null) {
        held.add(id);
      }
    }

    return held;
  };

  const readHeldImages = async (): Promise<ImageRecord[]> => {
    const images = await deps.transactions.transact(async (trx) => {
      const listed = await listImages(deps.transactions.read(trx));

      const held = await holdSources(
        trx,
        listed.map((image) => image.id),
      );

      return listed.filter((image) => held.has(image.id));
    });

    invariant(!isRefused(images));

    return images;
  };

  const createHeldImp = async (imp: HeldRecord): Promise<HeldImp> => {
    const known = await deps.transactions.transact(async (trx) => {
      const grants = await deps.grants.readCopied('kept', toTagged<ImpID>(imp.id), trx);
      const saved = await readBackupImp(deps.transactions.read(trx), imp, grants);

      const ids = saved.checkpoints.map((checkpoint) => checkpoint.id);

      if (saved.image !== undefined) {
        ids.push(saved.image.id);
      }

      return { imp: saved, held: await holdSources(trx, ids) };
    });

    invariant(!isRefused(known));

    return { ...known, disk: await createCopy(imp) };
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

    // before any imp, so no old grant goes in beside a secret that is bound anew during the run
    const access = deps.backup.database ? await readAccessParts(deps.db) : null;

    const listed = await listImps(deps.db);

    const shown = listed.filter((imp) => imp.claim?.isHidden !== true);

    const named = await readHeldImages();

    const archived = new Map<string, HeldImp>();

    const skipped: BackupManifest['skipped'][number][] = [];

    const skipImp = (imp: ImpRecord, why: string): void => {
      skipped.push({ id: imp.id, project: imp.project, name: imp.name, why });
    };

    const excluded = shown
      .filter((imp) => !imp.isBackedUp)
      .map((imp) => ({ id: imp.id, project: imp.project, name: imp.name }));

    for (const imp of shown) {
      if (!imp.isBackedUp) {
        continue;
      }

      if (imp.state === 'creating') {
        skipImp(imp, 'being created');
        continue;
      }

      try {
        const made = await deps.imps.tryWithImp(imp.id, (locked) => {
          if (locked === undefined) {
            throw new Error('removed since the run began');
          }

          return createHeldImp(locked);
        });

        if (!made.ran) {
          skipImp(imp, BUSY_REASON);

          getImpdLogger('backup').with({ imp: imp.name }).info('left out: {reason}', {
            reason: BUSY_REASON,
          });

          continue;
        }

        archived.set(imp.id, made.value);
      } catch (error) {
        skipImp(imp, getErrorMessage(error));

        getImpdLogger('backup')
          .with({ imp: imp.name })
          .warning('left out: {error}', { error: getErrorMessage(error) });
      }
    }

    const images = collectBackupImages(named, [...archived.values()]);

    const tree = await storage.openBackupTree({
      imps: [...archived].map(([id, saved]) => ({
        impId: id,
        key: saved.disk.key,
        checkpoints: saved.imp.checkpoints
          .filter((checkpoint) => saved.held.has(checkpoint.id))
          .map((checkpoint) => ({ id: checkpoint.id, key: checkpoint.storageKey })),
      })),
      images: images.map((image) => ({ digest: image.digest, key: image.storageKey })),
    });

    const upload = async () => {
      try {
        for (const imp of shown) {
          if (archived.has(imp.id) && !tree.impIds.has(imp.id)) {
            skipImp(imp, 'captured disk is missing');
          }
        }

        mkdirSync(paths.tree, { recursive: true });

        const manifest = readBackupManifest({
          tree,
          treePath: paths.tree,
          archived,
          images,
          excluded,
          skipped,
          access,
          database: deps.backup.database ? await treeFiles.writeDatabase() : null,
        });

        treeFiles.writeManifest(manifest);

        const names = shown.filter((imp) => tree.impIds.has(imp.id)).map((imp) => imp.name);

        const summary = await restic.backup(paths.tree, [
          `run=${runId}`,
          ...names.map((name) => `imp=${name}`),
          ...excluded.map((imp) => `excluded=${imp.name}`),
        ]);

        return { names, summary };
      } finally {
        treeFiles.removeDatabase();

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
      copies: new Map([...archived].map(([id, saved]) => [id, saved.disk])),
    });

    success.committed = true;
    retry.failures = 0;

    const report: Omit<BackupRun, 'durationMs'> = {
      snapshotId: uploaded.summary.snapshotId,
      imps: uploaded.names,
      skipped: skipped.map((imp) => ({ name: imp.name, reason: imp.why })),
      excluded: excluded.map((imp) => ({ name: imp.name, reason: NOT_BACKED_UP_REASON })),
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
