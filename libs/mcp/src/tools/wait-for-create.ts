import { formatImpRef } from '@impz/api';
import type { Imp } from '@impz/api';
import { OperationError, waitForOperation } from '@impz/client';
import { toSettledResult } from '@zgeoff/std';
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

  const ends = signal === null ? timeout.signal : AbortSignal.any([signal, timeout.signal]);

  try {
    const operation = await waitForOperation(context.client, id, { signal: ends });
    const imp = await context.client.imps.get({ name: operation.impId ?? '' }, { signal: ends });

    requireListed(context, imp);

    return `Created ${formatImpRef(imp)} (${imp.state}).\n${imp.url}`;
  } catch (error) {
    if (error instanceof OperationError) {
      await requireLeftImp(context, error.operation.impId);

      throw error;
    }

    if (timeout.signal.aborted) {
      return `pending: operation ${id} is still creating the imp. Call operation_wait with this ID.`;
    }

    throw error;
  } finally {
    cancel();
  }
}

// the guard may allow the imp by its ID alone
function requireListed(context: Readonly<ToolContext>, imp: Readonly<Imp>): void {
  if (!context.guard.isListed({ id: imp.id, project: imp.project ?? null, name: imp.name })) {
    context.guard.require(formatImpRef(imp));
  }
}

// A failed boot leaves its imp, which the guard may keep from this session
async function requireLeftImp(context: Readonly<ToolContext>, impId: string | null): Promise<void> {
  const left = await toSettledResult(context.client.imps.get({ name: impId ?? '' }));

  if (left.status === 'fulfilled') {
    requireListed(context, left.value);
  }
}
