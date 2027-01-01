import { test } from 'bun:test';
import { pickZfsRestoreTrials } from '../../../test-utils/drivers/restore-trials';
import { runRestoreTrial } from '../../../test-utils/drivers/run-restore-trial';
import { readZfsTestPool } from '../../../test-utils/vm/read-zfs-test-pool';

test
  .skipIf(readZfsTestPool() === null)
  .each(pickZfsRestoreTrials(process.env['IMP_TEST_ZFS_RESTORE_SHARD']))(
  'it recovers a ZFS restore after SIGKILL ($description)',
  async (row) => {
    await runRestoreTrial('zfs', row.trial);
  },
);
