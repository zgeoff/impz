import type { createDiskDriver } from '../../drivers/disk/create-disk-driver';
import { CAPTURE_ID, DISK_ID, FILES_ID, WORK_ID } from './constants';
import type { DiskCall } from './types';

type Driver = ReturnType<typeof createDiskDriver>;

export const DISK_CALLS = {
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
} satisfies Record<DiskCall, (driver: Driver) => Promise<unknown>>;
