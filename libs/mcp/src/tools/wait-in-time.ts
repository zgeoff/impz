import type { Changed } from '@impz/api';
import { ORPCError, OperationError, waitForOperation } from '@impz/client';
import type { ToolContext } from './define-tool';

// with the 25 s of the call before it, this stays under the minute after which many MCP clients
// give up on a call
const LATE_WAIT_MS = 25_000;

// Returns what a change made. Follows one that still runs, and returns null when it has not ended
// once the wait is over: after 25 s more, a cancel, or when the server stops. Throws when the
// change failed.
export async function waitInTime<T>(
  context: Readonly<Pick<ToolContext, 'client' | 'after' | 'waitSignal'>>,
  changed: Changed<T>,
  readResult: (impID: string, signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  if (changed.result !== null) {
    return changed.result;
  }

  if (changed.state !== 'running' || changed.operationID === null) {
    throw new ORPCError(changed.error?.code ?? changed.state, {
      message: changed.error?.message ?? `the change ended ${changed.state}`,
    });
  }

  const timeout = new AbortController();

  const cancel = context.after(LATE_WAIT_MS, () => {
    timeout.abort();
  });

  const ends = AbortSignal.any([context.waitSignal, timeout.signal]);

  try {
    const ended = await waitForOperation(context.client, changed.operationID, { signal: ends });

    if (ended.impId === null) {
      throw new Error('impd did not say which imp it changed');
    }

    return await readResult(ended.impId, ends);
  } catch (error) {
    if (ends.aborted && !(error instanceof OperationError)) {
      return null;
    }

    throw error;
  } finally {
    cancel();
  }
}
