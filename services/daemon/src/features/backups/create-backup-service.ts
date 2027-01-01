import { mkdirSync } from 'node:fs';
import type { BackupRestore, BackupRun, BackupStatus } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { CommandRunner } from '@impz/shared/commands/types';
import { buildBackoffMs } from '@impz/shared/limits/build-backoff-ms';
import { buildKeyedMutex } from '@impz/shared/limits/keyed-mutex';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Files, Hold, Holder } from '../../core/files/types';
import { isRefused } from '../../core/tables/refused';
import type { FilesID, ImpID } from '../../core/tables/types';
import type { BackupConfig } from './backup-config';
import type { BackupManifest } from './backup-manifest';
import { buildOverdueWarning } from './build-overdue-warning';
import { NOT_BACKED_UP_REASON } from './constants';
import { createBackupState, readLastBackupAt, writeBackupSuccess } from './create-backup-state';
import { createRepositoryUpkeep } from './create-repository-upkeep';
import { createTreeFiles } from './create-tree-files';
import { holdSources } from './hold-sources';
import { readBackupManifest } from './read-backup-manifest';
import type { ArchivedImp, CapturedDisk } from './read-backup-manifest';
import { readHostParts } from './read-host-parts';
import { createRestic, isResticLocked } from './restic';
import type { Restic } from './restic';
import { runRestore } from './run-restore';
import type {
  BackupCall,
  BackupHostParts,
  BackupImps,
  BackupPorts,
  BackupProgress,
  BackupRoom,
  BackupStorage,
  BackupStore,
  DatabaseFiles,
  HeldHostParts,
  HeldImp,
  HostImp,
  RestoreDeps,
  RestoreInput,
  Transact,
} from './types';

const RETRY_FIRST_MS = 5 * 60 * 1000;
const BUSY_REASON = 'busy with another job';

interface DiskCopy extends CapturedDisk {
  readonly id: FilesID;
  readonly key: string;
  readonly revision: number | null;
}

interface CopiedImp extends ArchivedImp {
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

interface BackupServiceDeps extends BackupPorts, Pick<RestoreDeps, 'openCopy' | 'readImage'> {
  readonly backup: BackupConfig;
  readonly hostParts: BackupHostParts;
  readonly store: BackupStore;
  readonly database: DatabaseFiles;
  readonly imps: BackupImps;
  readonly storage: BackupStorage;
  readonly restic?: Restic;
  readonly runCommand: CommandRunner;
  readonly files: Pick<Files, 'createFiles' | 'listFiles' | 'holdFiles' | 'dropFiles'>;
  readonly transact: Transact;
  readonly runHold: Hold;
  readonly restoreHold: Hold;
  readonly keptHolder: Holder;
  readonly now: () => number;
  readonly diskBudget: BackupRoom;
}

export function createBackupService(deps: BackupServiceDeps): BackupService {
  const now = deps.now;
  const readDate = () => new Date(now());
  const storage = deps.storage;
  const paths = deps.paths;
  const log = deps.buildLog();

  const restic =
    deps.restic ??
    createRestic({
      config: deps.backup,
      cacheDir: paths.cache,
      runCommand: deps.runCommand,
      ignoresChangeTime: storage.kind === 'xfs',
    });

  const stateFile = createBackupState(deps);
  const diskBudget = deps.diskBudget;

  const upkeep = createRepositoryUpkeep({
    restic,
    state: stateFile,
    prunes: deps.backup.forget,
    now,
    log,
  });

  const treeFiles = createTreeFiles({
    database: deps.database,
    paths,
    layout: deps.layout,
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

    const lastRunAt = await readLastBackupAt(deps.store, stateFile);

    return at - (lastRunAt?.getTime() ?? 0) >= intervalMs;
  };

  const restoreDeps = { ...deps, restic, state: stateFile, now: readDate };

  const readKept = async (imp: HostImp, revision: number | null): Promise<DiskCopy | null> => {
    if (revision === null) {
      return null;
    }

    const result = await deps.transact(async (trx) => {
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

      const copy = await deps.store.requireDiskCopy(trx, saved.id);

      if (copy.revision !== revision) {
        return null;
      }

      const refused = await deps.files.holdFiles(trx, saved.id, deps.runHold);

      return refused === null
        ? {
            id: saved.id,
            key: copy.storageKey,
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

  const createCopy = async (held: HeldImp): Promise<DiskCopy> => {
    const imp = held.imp;

    // with no VM, nothing can write its disk now
    const isAtRest = imp.state !== 'running' && imp.vmID === null;
    const revision = isAtRest ? await deps.store.readDiskRevision(imp.id) : null;

    const kept = await readKept(imp, revision);

    if (kept !== null) {
      return kept;
    }

    const id = toTagged<FilesID>(`bk-${Bun.randomUUIDv7()}`);

    const disk = await held.capture({
      id,
      holder: deps.runHold.holder,
      onWarning: (phase, error) => {
        const message =
          phase === 'freeze'
            ? 'no freeze, copied unsynced: {error}'
            : 'thaw failed (the agent thaws on its own): {error}';

        deps.buildLog(imp.name).warn(message, { error: getErrorMessage(error) });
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
  const readHost = async (): Promise<{ parts: HeldHostParts; imps: readonly HostImp[] }> => {
    const host = await deps.transact(async (trx) => ({
      parts: await readHostParts(deps, trx, deps.backup.database),
      imps: await deps.store.listImps(trx),
    }));

    invariant(!isRefused(host));

    return host;
  };

  const createCopiedImp = async (held: HeldImp): Promise<CopiedImp> => {
    const known = await deps.transact(async (trx) => {
      const saved = await held.readSaved(trx);

      return { imp: saved, held: await holdSources(deps, trx, saved.checkpoints) };
    });

    invariant(!isRefused(known));

    return { ...known, disk: await createCopy(held) };
  };

  const runBackup = async (signal?: AbortSignal): Promise<BackupRun> => {
    const success: RunSuccess = { committed: false };

    try {
      await diskBudget.requireRoom(0);

      return await runHeldBackup(success, signal);
    } catch (error) {
      // a run that somebody cancelled says nothing about the next one
      if (signal?.aborted !== true) {
        progress.failure = { code: readFailureCode(error, deps) };
      }

      throw error;
    } finally {
      if (!success.committed) {
        await deps.transact((trx) => deps.files.dropFiles(trx, deps.runHold));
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

    // a claim hides an imp while a move brings it here
    const shown = host.imps.filter((imp) => imp.claim?.isHidden !== true);

    const archived = new Map<string, CopiedImp>();

    const skipped: BackupManifest['skipped'][number][] = [];

    const skipImp = (imp: HostImp, why: string): void => {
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
        const made = await deps.imps.tryWithImp(imp.id, (held) => {
          if (held === undefined) {
            throw new Error('removed since the run began');
          }

          return createCopiedImp(held);
        });

        if (!made.ran) {
          skipImp(imp, BUSY_REASON);

          deps.buildLog(imp.name).info('left out: {reason}', { reason: BUSY_REASON });
          continue;
        }

        archived.set(imp.id, made.value);
      } catch (error) {
        skipImp(imp, getErrorMessage(error));

        deps.buildLog(imp.name).warn('left out: {error}', { error: getErrorMessage(error) });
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
          layout: deps.layout,
          buildDigestTag: deps.buildDigestTag,
          exportCopy: deps.copies.exportCopy,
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
          log.warn('could not close the backup tree: {error}', {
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
      snapshotID: uploaded.summary.snapshotId,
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
        log.warn(
          'kept every backup: a restore of every imp is unfinished; run it again to finish it, or give up on the imps it could not restore with impz backups restore --all --merge --at {now}',
          { now: readDate().toISOString() },
        );
      }
    } catch (error) {
      log.warn('FORGET FAILED: {error}', { error: getErrorMessage(error) });

      report.warning = 'Could not apply backup retention. See the daemon log for details.';
    }

    return { ...report, durationMs: Math.round(performance.now() - started) };
  };

  return {
    readProgress: async () => {
      const lastRunAt = await readLastBackupAt(deps.store, stateFile);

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
        lastRunAt: await readLastBackupAt(deps.store, stateFile),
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

          log.info(
            '{snapshotId}: {length} imps{skipped}, {dataAddedBytes} bytes added in {durationMs}ms',
            {
              snapshotId: run.snapshotID,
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

function readFailureCode(error: unknown, ports: Pick<BackupPorts, 'readErrorCode'>): string | null {
  return isResticLocked(error) ? 'REPOSITORY_LOCKED' : ports.readErrorCode(error);
}
