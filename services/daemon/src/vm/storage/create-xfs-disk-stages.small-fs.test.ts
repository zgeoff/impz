import { test } from 'bun:test';
import { RESTORE_TRIALS } from '../../test-utils/disk/restore-trials';
import { runRestoreTrial } from '../../test-utils/disk/run-restore-trial';

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined).each(RESTORE_TRIALS)(
  'it recovers an XFS restore after SIGKILL ($description)',
  async (row) => {
    await runRestoreTrial('xfs', row.trial);
  },
);
