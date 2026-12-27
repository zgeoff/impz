import { test } from 'bun:test';
import { diskContract } from '../../test-utils/disk/disk-contract';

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
