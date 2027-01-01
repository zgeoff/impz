import type { StageMark } from '../../core/drivers/disk/types';
import type { createDiskDriver } from '../../drivers/disk/create-disk-driver';
import { buildSleepStageKey } from '../../vm/storage/build-sleep-stage-key';
import { CAPTURE_ID, DISK_ID, FILES_ID, LIVE, WORK_ID } from './constants';
import type { DiskCall } from './types';

type Driver = ReturnType<typeof createDiskDriver>;

export const DISK_CALLS = {
  stageDisk: (driver: Driver) => driver.stageDisk(WORK_ID, FILES_ID),
  swapDisk: (driver: Driver, mark: StageMark) => driver.swapDisk(DISK_ID, WORK_ID, mark),
  dropStage: (driver: Driver) => driver.dropStage(WORK_ID),
  createDisk: (driver: Driver) => driver.createDisk(DISK_ID, FILES_ID),
  growDisk: (driver: Driver) => driver.growDisk(DISK_ID, 4096),
  captureDisk: (driver: Driver) => driver.captureDisk(DISK_ID, WORK_ID),
  commitStage: (driver: Driver) => driver.commitStage(WORK_ID, CAPTURE_ID),
  removeFiles: (driver: Driver) => driver.removeFiles(FILES_ID),
  markMemoryUsed: (driver: Driver) => driver.markMemoryUsed(FILES_ID),
  clearMemoryMark: (driver: Driver) => driver.clearMemoryMark(FILES_ID),
  resolveDisk: (driver: Driver) => Promise.resolve(driver.resolveDisk(DISK_ID)),
  readDiskBytes: (driver: Driver) => driver.readDiskBytes(DISK_ID),
  isMemoryUsed: (driver: Driver) => driver.isMemoryUsed(FILES_ID),
  readRoom: (driver: Driver) => driver.readRoom(),
  removeDisk: (driver: Driver) => driver.storage.removeImpDisk(DISK_ID, []),
  openStage: (driver: Driver) => driver.storage.openStage(buildSleepStageKey(DISK_ID, WORK_ID)),
  start: (driver: Driver) => driver.storage.start(LIVE),
  sweep: (driver: Driver) =>
    driver.storage.dropUnnamed(
      () => Promise.resolve({ ...LIVE, artifactKeys: new Set([CAPTURE_ID]) }),
      { isDryRun: false, isOrphans: true },
    ),
} satisfies Record<DiskCall, (driver: Driver, mark: StageMark) => Promise<unknown>>;
