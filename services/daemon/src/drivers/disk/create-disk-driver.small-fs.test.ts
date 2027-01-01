import { test } from 'bun:test';
import { diskContract } from '../../test-utils/drivers/disk-contract';

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it keeps the first disk clone across a kill without sharing later writes on XFS',
  async () => {
    await diskContract.checkClone('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it preserves a grown disk on replay and refuses to shrink it on XFS',
  async () => {
    await diskContract.checkGrowth('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it reuses a completed capture after the guest changes the disk on XFS',
  async () => {
    await diskContract.checkCapture('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it finds committed disk files after a kill on XFS',
  async () => {
    await diskContract.checkCommit('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it repeats file removal after a kill on XFS',
  async () => {
    await diskContract.checkRemoval('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it repeats disk removal after a kill and keeps the files it was cloned from on XFS',
  async () => {
    await diskContract.checkDiskRemoval('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it finds the files of an open sleep stage again after a kill on XFS',
  async () => {
    await diskContract.checkSleepStage('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it keeps the disk, the saved files and open work through a start that follows a kill on XFS',
  async () => {
    await diskContract.checkStart('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it repeats a sweep after a kill and keeps every live name on XFS',
  async () => {
    await diskContract.checkSweep('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it repeats markMemoryUsed beside saved memory after a kill on XFS',
  async () => {
    await diskContract.checkMemoryMark('xfs', 'markMemoryUsed');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it repeats clearMemoryMark beside saved memory after a kill on XFS',
  async () => {
    await diskContract.checkMemoryMark('xfs', 'clearMemoryMark');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it repeats resolveDisk after a kill with a missing disk and a used memory mark on XFS',
  async () => {
    await diskContract.checkRead('xfs', 'resolveDisk');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it repeats readDiskBytes after a kill with a missing disk and a used memory mark on XFS',
  async () => {
    await diskContract.checkRead('xfs', 'readDiskBytes');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it repeats isMemoryUsed after a kill with a missing disk and a used memory mark on XFS',
  async () => {
    await diskContract.checkRead('xfs', 'isMemoryUsed');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it repeats readRoom after a kill with a missing disk and a used memory mark on XFS',
  async () => {
    await diskContract.checkRead('xfs', 'readRoom');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it retains every live name and a checkpoint pinned after its imp let go on XFS',
  async () => {
    await diskContract.checkRetention('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it captures a frozen guest while another removal waits on XFS',
  async () => {
    await diskContract.checkParallelCapture('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it restages a disk from another host after a kill on XFS',
  async () => {
    await diskContract.checkStage('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it keeps the old disk and proves the swap after a kill on XFS',
  async () => {
    await diskContract.checkSwap('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it repeats stage removal after a kill without losing the new disk on XFS',
  async () => {
    await diskContract.checkDrop('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it leaves the disk unchanged after losing a stage on XFS',
  async () => {
    await diskContract.checkLostStage('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it reports an unsettled swap when both disks are missing on XFS',
  async () => {
    await diskContract.checkMissingDisks('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it restores a migrated checkpoint by its storage key on XFS',
  async () => {
    await diskContract.checkMigratedDisk('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it keeps the displaced disk when another disk appears after a swap on XFS',
  async () => {
    await diskContract.checkConflict('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it clears a failed stage after a flush error on XFS',
  async () => {
    await diskContract.checkFailedStage('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it installs and recognizes a disk without a prior imp directory on XFS',
  async () => {
    await diskContract.checkInstall('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it refuses to install a stage with the wrong mark on XFS',
  async () => {
    await diskContract.checkWrongMark('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it refuses to follow a link in place of a staged disk on XFS',
  async () => {
    await diskContract.checkLink('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it keeps a conflicting old file before a swap on XFS',
  async () => {
    await diskContract.checkSavedLink('xfs');
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it holds the staged inode through a lost file on XFS',
  async () => {
    await diskContract.checkInode('xfs');
  },
);
