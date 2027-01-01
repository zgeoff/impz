import type { Config } from '../config';
import { createDiskBudget } from '../core/files/disk-budget';
import type { DiskBudget } from '../core/files/disk-budget';
import { createDiskUsageCache } from '../core/files/disk-usage-cache';
import type { DiskUsageCache } from '../core/files/disk-usage-cache';
import { listCheckpoints } from '../features/checkpoints/checkpoint-record';
import { buildCheckpointStore } from './build-checkpoint-store';
import type { ImpdDeps } from './impd-deps';

export interface ImpdStorage {
  // the keys whose files are in place before their row, which a sweep reads as live names
  readonly publishingKeys: Set<string>;
  readonly diskBudget: DiskBudget;
  readonly diskUsage: DiskUsageCache;
}

// What impd counts of its disk: the room that is left, and what each imp takes
export function createImpdStorage(
  config: Pick<Config, 'storageBackend' | 'diskReserveBytes'>,
  deps: Readonly<ImpdDeps>,
): ImpdStorage {
  const storage = deps.storage;
  const zfsCommitDelayMs = config.storageBackend === 'zfs' ? 20_000 : 0;

  return {
    publishingKeys: new Set(),
    diskBudget: createDiskBudget({
      storage: deps.readDiskSpace === undefined ? storage : { readUsage: deps.readDiskSpace },
      reserveBytes: config.diskReserveBytes,
      releaseDelayMs: zfsCommitDelayMs,
    }),
    diskUsage: createDiskUsageCache({
      db: deps.db,
      storage,
      listCheckpointIDs: async (impID) => {
        const checkpoints = await listCheckpoints(buildCheckpointStore(deps.db), impID);

        return checkpoints.map((checkpoint) => checkpoint.id);
      },
      now: deps.clock.now,
      startTimer: deps.clock.schedule,
    }),
  };
}
