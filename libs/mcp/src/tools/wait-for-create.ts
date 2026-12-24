import { formatImpRef } from '@impz/api';
import type { Imp } from '@impz/api';
import { ORPCError, OperationError, waitForOperation } from '@impz/client';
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
    const imp = await readCreated(context, id, ends);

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

async function readCreated(
  context: Readonly<ToolContext>,
  id: string,
  signal: Readonly<AbortSignal>,
): Promise<Imp> {
  const ended = await toSettledResult(waitForOperation(context.client, id, { signal }));

  if (ended.status === 'rejected') {
    if (ended.reason instanceof OperationError) {
      await requireLeftImp(context, ended.reason.operation.impId, signal);
    }

    throw ended.reason;
  }

  const imp = await context.client.imps.get({ name: ended.value.impId ?? '' }, { signal });

  requireListed(context, imp);

  return imp;
}

// A failed boot leaves its imp, which the guard may keep from this session. Until impd says that the
// imp is gone, a lookup that fails hides why the create did.
async function requireLeftImp(
  context: Readonly<ToolContext>,
  impId: string | null,
  signal: Readonly<AbortSignal>,
): Promise<void> {
  if (impId === null) {
    return;
  }

  const left = await toSettledResult(context.client.imps.get({ name: impId }, { signal }));

  if (left.status === 'fulfilled') {
    requireListed(context, left.value);

    return;
  }

  if (!(left.reason instanceof ORPCError && left.reason.code === 'NOT_FOUND')) {
    throw left.reason;
  }
}

// the guard may allow the imp by its ID alone
function requireListed(context: Readonly<ToolContext>, imp: Readonly<Imp>): void {
  if (!context.guard.isListed({ id: imp.id, project: imp.project ?? null, name: imp.name })) {
    context.guard.require(formatImpRef(imp));
  }
}
