import { test } from 'bun:test';
import { checkHostReplay } from '../../test-utils/drivers/check-host-replay';

test.skipIf(process.env['IMP_HOST_TESTS'] !== 'required' && process.getuid?.() !== 0)(
  'it restores limits and rejects a reused PID after a kill before the linux write',
  async () => {
    await checkHostReplay('linux', 'before');
  },
);

test.skipIf(process.env['IMP_HOST_TESTS'] !== 'required' && process.getuid?.() !== 0)(
  'it restores limits and rejects a reused PID after a kill after the linux write',
  async () => {
    await checkHostReplay('linux', 'after');
  },
);
