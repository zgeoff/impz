import type { Changed } from '@impz/api';
import { OperationError } from '@impz/client';
import type { ToolContext } from './define-tool';

// with the 25 s of the call before it, this stays under the minute after which many MCP clients
// give up on a call
const LATE_WAIT_MS = 25_000;

// Follows a change that impd answered, and returns null when it still runs once the wait is over:
// after 25 s more, a cancel, or when the server stops. A change that failed throws.
export async function waitInTime<T, R>(
  context: Readonly<Pick<ToolContext, 'after' | 'waitSignal'>>,
  changed: Changed<T>,
  follow: (signal: AbortSignal) => Promise<R>,
): Promise<R | null> {
  const timeout = new AbortController();

  const cancel = context.after(LATE_WAIT_MS, () => {
    timeout.abort();
  });

  const ends = AbortSignal.any([context.waitSignal, timeout.signal]);

  try {
    return await follow(ends);
  } catch (error) {
    if (changed.state === 'running' && ends.aborted && !(error instanceof OperationError)) {
      return null;
    }

    throw error;
  } finally {
    cancel();
  }
}
