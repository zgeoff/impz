import { test } from 'bun:test';
import { RESTORE_TRIALS } from '../../../test-utils/disk/restore-trials';
import { runRestoreTrial } from '../../../test-utils/disk/run-restore-trial';
import { readZfsTestPool } from '../../../test-utils/vm/read-zfs-test-pool';

test.skipIf(readZfsTestPool() === null).each(RESTORE_TRIALS)(
  'it recovers a ZFS restore after SIGKILL ($description)',
  async (row) => {
    await runRestoreTrial('zfs', row.trial);
  },
);
