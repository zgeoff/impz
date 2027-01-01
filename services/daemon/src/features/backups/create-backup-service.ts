import { mkdirSync } from 'node:fs';
import type { BackupRestore, BackupRun, BackupStatus } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { buildBackoffMs } from '@impz/shared/limits/build-backoff-ms';
import { buildKeyedMutex } from '@impz/shared/limits/keyed-mutex';
import { isRecord, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { createSyncedDiskCapture } from '../../core/capture/create-synced-disk-capture';
import type { Left } from '../../core/definition/types';
import type { DiskBudget } from '../../core/files/disk-budget';
import type { Files, Hold, Holder } from '../../core/files/types';
import type { Transactions } from '../../core/tables/create-transactions';
import { isRefused } from '../../core/tables/refused';
import type { FilesID, ImpID, Trx } from '../../core/tables/types';
import type { HeldRecord } from '../../core/turns/types';
import { listImps } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase, OpenImpDatabase } from '../../platform/db/open-database';
import { ImpdError } from '../../platform/errors/impd-error';
import type { CommandRunner } from '../../platform/process/command-runner';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildBackupPaths } from '../../vm/storage/build-imp-paths';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { BackupConfig } from './backup-config';
import type { BackupManifest } from './backup-manifest';
import { buildOverdueWarning } from './build-overdue-warning';
import { NOT_BACKED_UP_REASON } from './constants';
import {
  createBackupState,
  readBackupDiskRevision,
  readLastBackupAt,
  writeBackupSuccess,
} from './create-backup-state';
import { createRepositoryUpkeep } from './create-repository-upkeep';
import { createTreeFiles } from './create-tree-files';
import { holdSources } from './hold-sources';
import { readBackupImp } from './read-backup-imp';
import { readBackupManifest } from './read-backup-manifest';
import type { ArchivedImp, CapturedDisk } from './read-backup-manifest';
import { readHostParts } from './read-host-parts';
import { createRestic, isResticLocked } from './restic';
import type { Restic } from './restic';
import { runRestore } from './run-restore';
import type {
  BackupCall,
  BackupImps,
  BackupPartDeps,
  BackupProgress,
  HeldHostParts,
  RestoreInput,
  RestoredImpDeps,
} from './types';

const RETRY_FIRST_MS = 5 * 60 * 1000;
const BUSY_REASON = 'busy with another job';

interface DiskCopy extends CapturedDisk {
  readonly id: FilesID;
  readonly key: string;
  readonly revision: number | null;
}

interface HeldImp extends ArchivedImp {
  readonly disk: DiskCopy;

  // the files of its checkpoints that the run holds
  readonly held: ReadonlySet<string>;
}

interface RunSuccess {
  committed: boolean;
}

interface BackupService {
  // finds when the last run before this start of impd worked, so a warning can tell
  readonly readProgress: () => Promise<void>;
  readonly listWarnings: () => readonly { readonly code: string; readonly message: string }[];

  readonly runBackup: (call?: BackupCall) => Promise<BackupRun>;
  readonly readStatus: () => Promise<BackupStatus>;
  readonly restoreBackup: (input: RestoreInput, call?: BackupCall) => Promise<BackupRestore>;
  readonly checkBackups: (subset?: string, call?: BackupCall) => Promise<void>;
  readonly runScheduled: () => Promise<void>;
}

interface BackupServiceDeps extends BackupPartDeps {
  readonly dataDir: string;
  readonly backup: BackupConfig;
  readonly db: ImpDatabase;
  readonly openDatabase: OpenImpDatabase;
  readonly imps: BackupImps;
  readonly requireCreatable: RestoredImpDeps['requireCreatable'];
  readonly runCreate: RestoredImpDeps['runCreate'];

  // what an imp has that no backup of it keeps
  readonly readLeft: (path: 'kept', id: ImpID, trx: Trx) => Promise<readonly Left[]>;
  readonly storage: StorageBackend;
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

  const upkeep = createRepositoryUpkeep({
    restic,
    state: stateFile,
    prunes: deps.backup.forget,
    now,
  });

  const treeFiles = createTreeFiles({
    db: deps.db,
    paths,
    now,
    withRoom: (bytes, work) => diskBudget.withRoom(bytes, work),
  });

  const mutex = buildKeyedMutex();
  const runExclusive = <T>(task: () => Promise<T>) => mutex.runExclusive('backup', task);

  const runAsked = <T>(call: BackupCall | undefined, task: () => Promise<T>) =>
    runExclusive(async () => {
      call?.signal.throwIfAborted();

      await call?.requireLive();

      return task();
    });

  const retry = { failures: 0, lastFailureAt: 0 };
  const intervalMs = deps.backup.intervalS * 1000;
  const progress: BackupProgress = { intervalMs, lastSuccessMs: now(), failure: null };

  const probeRunDue = async (): Promise<boolean> => {
    const at = now();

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

  // The parts come from the same moment as the list of imps, and before any imp's own grants, so no
  // old grant goes in beside a secret that is bound anew during the run.
  const readHost = async (): Promise<{ parts: HeldHostParts; imps: ImpRecord[] }> => {
    const host = await deps.transactions.transact(async (trx) => {
      const db = deps.transactions.read(trx);

      return {
        parts: await readHostParts(deps, { trx, db }, deps.backup.database),
        imps: await listImps(db),
      };
    });

    invariant(!isRefused(host));

    return host;
  };

  const createHeldImp = async (imp: HeldRecord): Promise<HeldImp> => {
    const known = await deps.transactions.transact(async (trx) => {
      const queries = deps.transactions.read(trx);
      const id = toTagged<ImpID>(imp.id);

      const saved = await readBackupImp(queries, imp, {
        grants: await deps.grants.readCopied('kept', id, trx),
        'network-policy': await deps.policies.readCopied('kept', id, trx),
        checkpoints: await deps.checkpoints.readCopied('kept', queries, imp.id),
        left: await deps.readLeft('kept', id, trx),
      });

      return { imp: saved, held: await holdSources(deps, trx, saved.checkpoints) };
    });

    invariant(!isRefused(known));

    return { ...known, disk: await createCopy(imp) };
  };

  const runBackup = async (signal?: AbortSignal): Promise<BackupRun> => {
    const success: RunSuccess = { committed: false };

    try {
      await diskBudget.requireRoom(0);

      return await runHeldBackup(success, signal);
    } catch (error) {
      // a run that somebody cancelled says nothing about the next one
      if (signal?.aborted !== true) {
        progress.failure = { code: readFailureCode(error) };
      }

      throw error;
    } finally {
      if (!success.committed) {
        await deps.transactions.transact((trx) => deps.files.dropFiles(trx, deps.runHold));
      }
    }
  };

  const runHeldBackup = async (success: RunSuccess, signal?: AbortSignal): Promise<BackupRun> => {
    const started = performance.now();
    const runId = Bun.randomUUIDv7();

    await restic.setupRepository();

    // A lock a crashed prune left would block the run.
    await restic.unlock();

    const host = await readHost();

    const shown = host.imps.filter((imp) => imp.claim?.isHidden !== true);

    const archived = new Map<string, HeldImp>();

    const skipped: BackupManifest['skipped'][number][] = [];

    const skipImp = (imp: ImpRecord, why: string): void => {
      skipped.push({ id: imp.id, project: imp.project, name: imp.name, why });
    };

    const excluded = shown
      .filter((imp) => !imp.isBackedUp)
      .map((imp) => ({ id: imp.id, project: imp.project, name: imp.name }));

    for (const imp of shown) {
      signal?.throwIfAborted();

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

    const tree = await storage.openBackupTree({
      imps: [...archived].map(([id, saved]) => ({
        impId: id,
        key: saved.disk.key,
        checkpoints: saved.imp.checkpoints
          .filter((checkpoint) => saved.held.has(checkpoint.id))
          .map((checkpoint) => ({ id: checkpoint.id, key: checkpoint.storageKey })),
      })),
      images: Object.values(host.parts.parts).flatMap((part) =>
        part.files.map((file) => ({ digest: file.digest, key: file.storageKey })),
      ),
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
          host: host.parts,
          excluded,
          skipped,
          database: deps.backup.database ? await treeFiles.writeDatabase() : null,
        });

        treeFiles.writeManifest(manifest);

        const names = shown.filter((imp) => tree.impIds.has(imp.id)).map((imp) => imp.name);

        const tags = [
          `run=${runId}`,
          ...names.map((name) => `imp=${name}`),
          ...excluded.map((imp) => `excluded=${imp.name}`),
        ];

        signal?.throwIfAborted();

        const summary = await restic.backup(paths.tree, tags, signal);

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
    progress.lastSuccessMs = now();
    progress.failure = null;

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

  return {
    readProgress: async () => {
      const lastRunAt = await readLastBackupAt(deps.db, stateFile);

      progress.lastSuccessMs = lastRunAt?.getTime() ?? progress.lastSuccessMs;
    },

    listWarnings: () => {
      const overdue = buildOverdueWarning(progress, now());

      return overdue === null ? [] : [overdue];
    },

    runBackup: (call) => runAsked(call, () => runBackup(call?.signal)),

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

    restoreBackup: (input, call) =>
      runAsked(call, () => runRestore(restoreDeps, input, call?.signal)),

    checkBackups: (subset, call) => runAsked(call, () => upkeep.runCheck(subset, call?.signal)),

    runScheduled: () =>
      runExclusive(async () => {
        if (!(await probeRunDue())) {
          await upkeep.retryPrune();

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
          await upkeep.runDue();
        }
      }),
  };
}

function readFailureCode(error: unknown): string | null {
  if (isResticLocked(error)) {
    return 'REPOSITORY_LOCKED';
  }

  return error instanceof ImpdError ? String(error.code) : null;
}
