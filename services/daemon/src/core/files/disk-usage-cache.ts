import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { startRealTimer } from '../../platform/process/start-real-timer';
import type { StartTimer } from '../../platform/process/start-timer';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { listSleepKeys } from './artifacts/list-sleep-keys';

const REFRESH_DELAY_MS = 10_000;

interface MeasuredDisk {
  // what a destroy of the imp frees
  readonly bytes: number;
  readonly isUpperBound: boolean;
}

export interface DiskUsageCache {
  readonly runPass: () => Promise<void>;
  readonly requestRefresh: () => void;
  readonly read: (impId: string) => MeasuredDisk | undefined;
  readonly stop: () => void;
}

interface DiskUsageCacheDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'measureUsage'>;
  readonly listCheckpointIDs: (impID: string) => Promise<string[]>;
  readonly now: () => number;
  readonly startTimer?: StartTimer;
}

// measuring usage on XFS runs FIEMAP over every file, too slow for a listing to wait on
export function createDiskUsageCache(deps: DiskUsageCacheDeps): DiskUsageCache {
  const now = deps.now;
  const startTimer = deps.startTimer ?? startRealTimer;

  const state: {
    usage: Map<string, MeasuredDisk>;
    running: Promise<void> | null;
    cancelRefresh: (() => void) | null;
    lateDueAtMs: number | null;
    isStopped: boolean;
  } = {
    usage: new Map(),
    running: null,
    cancelRefresh: null,
    lateDueAtMs: null,
    isStopped: false,
  };

  const readUsagePass = async (): Promise<void> => {
    try {
      const imps = await listImps(deps.db);

      const listed = await Promise.all(
        imps.map(async (imp) => ({
          impId: imp.id,
          checkpointIds: await deps.listCheckpointIDs(imp.id),
          sleepKeys: await listSleepKeys(deps.db, imp.id),
        })),
      );

      const report = await deps.storage.measureUsage(listed);

      const kept = listed.flatMap((imp) => {
        const usage = report.imps.get(imp.impId);
        const last = state.usage.get(imp.impId);

        // a file that the pass did not reach can hold some of the bytes too
        if (usage !== undefined) {
          const isUpperBound = usage.isUpperBound || report.isPartial;

          return [[imp.impId, { bytes: usage.exclusiveBytes, isUpperBound }] as const];
        }

        // a copy made since the last count can share some of the bytes
        return last === undefined
          ? []
          : [[imp.impId, { bytes: last.bytes, isUpperBound: true }] as const];
      });

      state.usage = new Map(kept);
    } catch (error) {
      getImpdLogger('disk').warning('disk usage: {error}', { error: getErrorMessage(error) });
    }
  };

  const runOnePass = async (): Promise<void> => {
    if (state.running !== null) {
      await state.running;

      return;
    }

    state.running = readUsagePass();

    try {
      await state.running;
    } finally {
      state.running = null;
    }
  };

  const runAfterCurrent = async (): Promise<void> => {
    await state.running;

    if (!state.isStopped) {
      await runOnePass();
    }
  };

  const startRefreshTimer = (durationMs: number): void => {
    state.cancelRefresh = startTimer(() => {
      const lateDueAtMs = state.lateDueAtMs;

      state.cancelRefresh = null;
      state.lateDueAtMs = null;

      ignoreRejection(runAfterCurrent(), 'the pass logs its own failure');

      if (lateDueAtMs !== null) {
        startRefreshTimer(Math.max(0, lateDueAtMs - now()));
      }
    }, durationMs);
  };

  return {
    runPass: runOnePass,
    requestRefresh: () => {
      if (state.isStopped) {
        return;
      }

      if (state.cancelRefresh === null) {
        startRefreshTimer(REFRESH_DELAY_MS);
      } else {
        state.lateDueAtMs = now() + REFRESH_DELAY_MS;
      }
    },
    read: (impId) => state.usage.get(impId),
    stop: () => {
      state.isStopped = true;

      if (state.cancelRefresh !== null) {
        state.cancelRefresh();

        state.cancelRefresh = null;
      }
    },
  };
}
