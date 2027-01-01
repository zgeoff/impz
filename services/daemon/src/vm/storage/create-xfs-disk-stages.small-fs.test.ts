import { test } from 'bun:test';
import { RESTORE_TRIALS } from '../../test-utils/drivers/restore-trials';
import { runRestoreTrial } from '../../test-utils/drivers/run-restore-trial';

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined).each(RESTORE_TRIALS)(
  'it recovers an XFS restore after SIGKILL ($description)',
  async (row) => {
    await runRestoreTrial('xfs', row.trial);
  },
);
