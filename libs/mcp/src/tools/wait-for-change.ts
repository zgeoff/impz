import { formatImpRef, pickMadeCheckpoint } from '@impz/api';
import type { Imp, Operation } from '@impz/api';
import { ORPCError, OperationError, waitForOperation } from '@impz/client';
import { toSettledResult } from '@zgeoff/std';
import type { ToolContext } from './define-tool';
import { formatPendingOperation } from './format-pending-operation';

// Under the minute after which many MCP clients give up on a call
const WAIT_MS = 50_000;

interface ChangeWait {
  readonly operationID: string;

  // what the pending answer says that the operation is doing, such as "creating the imp"
  readonly doing: string;
}

// Waits for an operation and says how it went, or that it is still pending once the wait is over:
// after 50 s, a cancel, or when the server stops.
export async function waitForChange(
  context: Readonly<ToolContext>,
  wait: ChangeWait,
): Promise<string> {
  const timeout = new AbortController();

  const cancel = context.after(WAIT_MS, () => {
    timeout.abort();
  });

  const ends = AbortSignal.any([context.waitSignal, timeout.signal]);

  try {
    return await readOutcome(context, wait.operationID, ends);
  } catch (error) {
    if (ends.aborted && !(error instanceof OperationError)) {
      return formatPendingOperation(wait.operationID, wait.doing);
    }

    throw error;
  } finally {
    cancel();
  }
}

async function readOutcome(
  context: Readonly<ToolContext>,
  id: string,
  signal: Readonly<AbortSignal>,
): Promise<string> {
  const ended = await toSettledResult(waitForOperation(context.client, id, { signal }));

  if (ended.status === 'rejected') {
    if (ended.reason instanceof OperationError) {
      // the error says why the work failed, which the guard may keep from this session
      await readListedImp(context, ended.reason.operation.impID, signal);
    }

    throw ended.reason;
  }

  // work on the host, such as a clean-up, has no imp
  if (ended.value.impID === null) {
    return `Operation ${id} succeeded.`;
  }

  const imp = await readListedImp(context, ended.value.impID, signal);

  if (imp === null) {
    return `Operation ${id} succeeded, and its imp is gone.`;
  }

  if (ended.value.kind === 'imp.create') {
    return `Created ${formatImpRef(imp)} (${imp.state}).\n${imp.url}`;
  }

  if (ended.value.kind === 'files.capture') {
    return readCaptureOutcome(context, { imp, work: ended.value }, signal);
  }

  return formatSuccess(id, imp);
}

// The imp of an operation, and null once impd says that it is gone. A failed boot leaves its imp.
// Throws when the guard keeps the imp from this session, or when the lookup fails.
async function readListedImp(
  context: Readonly<ToolContext>,
  impID: string | null,
  signal: Readonly<AbortSignal>,
): Promise<Imp | null> {
  if (impID === null) {
    return null;
  }

  const found = await toSettledResult(context.client.imps.get({ name: impID }, { signal }));

  if (found.status === 'rejected') {
    if (found.reason instanceof ORPCError && found.reason.code === 'NOT_FOUND') {
      return null;
    }

    throw found.reason;
  }

  const imp = found.value;

  // the guard may allow the imp by its ID alone
  if (!context.guard.isListed({ id: imp.id, project: imp.project ?? null, name: imp.name })) {
    context.guard.require(formatImpRef(imp));
  }

  return imp;
}

interface EndedCapture {
  readonly imp: Imp;
  readonly work: Operation;
}

// a capture can serve a backup or a move too, which leaves no checkpoint
async function readCaptureOutcome(
  context: Readonly<ToolContext>,
  ended: EndedCapture,
  signal: Readonly<AbortSignal>,
): Promise<string> {
  const checkpoints = await context.client.checkpoints.list({ name: ended.imp.id }, { signal });

  const made = pickMadeCheckpoint(checkpoints, ended.work);

  return made === undefined
    ? formatSuccess(ended.work.id, ended.imp)
    : `Saved ${made.label ?? made.id} on ${formatImpRef(ended.imp)}.`;
}

// the imp can have changed again since the work ended, so its state alone would not tell the outcome
function formatSuccess(id: string, imp: Readonly<Imp>): string {
  const text = `Operation ${id} succeeded. ${formatImpRef(imp)} is now ${imp.state}.`;

  return imp.error === undefined ? text : `${text}\n${imp.error}`;
}
