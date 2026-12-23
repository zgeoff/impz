import { formatImpRef } from '@impz/api';
import { OperationError, waitForOperation } from '@impz/client';
import type { ToolContext } from './define-tool';

// Under the minute after which many MCP clients give up on a call
const WAIT_MS = 50_000;

// Waits for a create and says how it went, or that it is still pending once the wait is over.
export async function waitForCreate(
  context: Readonly<ToolContext>,
  id: string,
  signal: Readonly<AbortSignal> | null,
): Promise<string> {
  const timeout = new AbortController();

  const cancel = context.after(WAIT_MS, () => {
    timeout.abort();
  });

  try {
    const operation = await waitForOperation(context.client, id, {
      signal: signal === null ? timeout.signal : AbortSignal.any([signal, timeout.signal]),
    });

    const imp = await context.client.imps.get({ name: operation.impId ?? '' });

    return `Created ${formatImpRef(imp)} (${imp.state}).\n${imp.url}`;
  } catch (error) {
    if (timeout.signal.aborted && !(error instanceof OperationError)) {
      return `pending: operation ${id} is still creating the imp. Call operation_wait with this ID.`;
    }

    throw error;
  } finally {
    cancel();
  }
}
