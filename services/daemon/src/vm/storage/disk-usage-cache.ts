import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import { listCheckpoints } from '../../platform/db/checkpoint-record';
import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { startRealTimer } from '../../platform/process/start-real-timer';
import type { StartTimer } from '../../platform/process/start-timer';
import { listSleepKeys } from './artifacts/list-sleep-keys';
import type { ImpDiskUsage, StorageBackend } from './storage-backend';

const REFRESH_DELAY_MS = 10_000;

export interface CachedDiskUsage extends ImpDiskUsage {
  readonly measuredAt: Date;
  readonly isPartial: boolean;
}

export interface DiskUsageCache {
  readonly runPass: () => Promise<void>;
  readonly requestRefresh: () => void;
  readonly read: (impId: string) => CachedDiskUsage | undefined;
  readonly readExclusiveTotal: () => number;
  readonly stop: () => void;
}

interface DiskUsageCacheDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'measureUsage'>;
  readonly now: () => number;
  readonly refreshDelayMs?: number;
  readonly startTimer?: StartTimer;
}

// measuring usage on XFS runs FIEMAP over every file, too slow for a listing to wait on
export function createDiskUsageCache(deps: DiskUsageCacheDeps): DiskUsageCache {
  const now = deps.now;
  const refreshDelayMs = deps.refreshDelayMs ?? REFRESH_DELAY_MS;
  const startTimer = deps.startTimer ?? startRealTimer;

  const state: {
    usage: Map<string, CachedDiskUsage>;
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
    const measuredAt = new Date(now());

    try {
      const imps = await listImps(deps.db);

      const listed = await Promise.all(
        imps.map(async (imp) => {
          const checkpoints = await listCheckpoints(deps.db, imp.id);

          return {
            impId: imp.id,
            checkpointIds: checkpoints.map((checkpoint) => checkpoint.id),
            sleepKeys: await listSleepKeys(deps.db, imp.id),
          };
        }),
      );

      const report = await deps.storage.measureUsage(listed);

      const kept = listed.flatMap((imp) => {
        const usage = report.imps.get(imp.impId);
        const last = state.usage.get(imp.impId);

        if (usage !== undefined) {
          return [[imp.impId, { ...usage, measuredAt, isPartial: report.isPartial }] as const];
        }

        return last === undefined ? [] : [[imp.impId, last] as const];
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
        startRefreshTimer(refreshDelayMs);
      } else {
        state.lateDueAtMs = now() + refreshDelayMs;
      }
    },
    read: (impId) => state.usage.get(impId),
    readExclusiveTotal: () =>
      [...state.usage.values()].reduce((total, usage) => total + usage.exclusiveBytes, 0),
    stop: () => {
      state.isStopped = true;

      if (state.cancelRefresh !== null) {
        state.cancelRefresh();

        state.cancelRefresh = null;
      }
    },
  };
}
