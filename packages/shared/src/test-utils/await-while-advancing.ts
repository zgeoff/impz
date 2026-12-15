import { waitFor } from '@zgeoff/testing';
import type { WaitForOptions } from '@zgeoff/testing';

const pendingWork = new Error('the work has not settled');

// Waits for work whose timers sit on a clock the test can only move, such as the test daemon's,
// calling advance before each check until the work settles. Returns what the work returned or
// throws what it threw, and throws once the wait's timeout passes first.
export async function awaitWhileAdvancing<T>(
  work: Promise<T>,
  advance: () => void,
  options: WaitForOptions = {},
): Promise<T> {
  const state = { isSettled: false };

  const watching = (async () => {
    await Promise.allSettled([work]);

    state.isSettled = true;
  })();

  await waitFor(() => {
    if (state.isSettled) {
      return;
    }

    advance();
    throw pendingWork;
  }, options);

  await watching;

  return work;
}
