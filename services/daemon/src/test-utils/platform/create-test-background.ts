import { createBackgroundWork } from '@zgeoff/std';
import type { BackgroundWork } from '@zgeoff/std';

// Owns the background work of one test. A failure of the work fails the test as an uncaught error,
// where impd logs it.
export function createTestBackground(onError: (error: unknown) => void = raise): BackgroundWork {
  return createBackgroundWork({ onError });
}

function raise(error: unknown): void {
  queueMicrotask(() => {
    throw error;
  });
}
