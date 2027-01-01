import type { Clock } from '@zgeoff/std';
import { VM_DEADLINES } from '../../../core/drivers/vm/vm-deadlines';

export async function waitForVmIdentity<T>(
  read: () => T | null,
  clock: Pick<Clock, 'now' | 'sleep'>,
): Promise<T | null> {
  const deadlineMs = clock.now() + VM_DEADLINES.launchMs;
  let identity = read();

  // Procfs provides no notification when exec makes the command line readable again.
  while (identity === null && clock.now() < deadlineMs) {
    await clock.sleep(2);

    identity = read();
  }

  return identity;
}
