import type { Changed, Operation } from '@impz/api';
import { ORPCError, OperationError, waitForOperation } from '@impz/client';
import type { ToolContext } from './define-tool';

// many MCP clients give up on a call after a minute
const WAIT_MS = 50_000;

type WaitContext = Readonly<Pick<ToolContext, 'client' | 'after' | 'waitSignal'>>;

type ReadResult<T> = (impID: string, signal: AbortSignal, ended: Operation) => Promise<T>;

interface PendingWait {
  readonly kind: 'pending';

  // null when impd had not answered the call yet
  readonly operationID: string | null;
}

export type WaitedChange<T> = PendingWait | { readonly kind: 'ended'; readonly result: T };

// Returns what a change made, through `readResult` when it ended after the answer to its call, or
// that it has not ended 50 s after the call began. Once impd has answered, a cancel and the server's
// stop end the wait too. Throws when the change failed.
export async function waitInTime<T, R>(
  context: WaitContext,
  answer: Promise<Changed<T>>,
  readResult: ReadResult<R>,
): Promise<WaitedChange<T | R>> {
  const timeout = new AbortController();

  const over = Promise.withResolvers<PendingWait>();
  let operationID: string | null = null;

  const readAnswer = async () => {
    const changed = await answer;

    operationID = changed.operationID;

    return changed;
  };

  const cancel = context.after(WAIT_MS, () => {
    timeout.abort();
    over.resolve({ kind: 'pending', operationID });
  });

  const ends = AbortSignal.any([context.waitSignal, timeout.signal]);

  try {
    return await Promise.race([
      followChange(context, readAnswer(), { readResult, ends }),
      over.promise,
    ]);
  } finally {
    cancel();
  }
}

interface EndedWork<T> {
  readonly readResult: ReadResult<T>;
  readonly ends: AbortSignal;
}

async function followChange<T, R>(
  context: WaitContext,
  answer: Promise<Changed<T>>,
  work: EndedWork<R>,
): Promise<WaitedChange<T | R>> {
  const changed = await answer;

  if (changed.result !== null) {
    return { kind: 'ended', result: changed.result };
  }

  if (changed.state !== 'running' || changed.operationID === null) {
    throw new ORPCError(changed.error?.code ?? changed.state, {
      message: changed.error?.message ?? `the change ended ${changed.state}`,
    });
  }

  try {
    const ended = await waitForOperation(context.client, changed.operationID, {
      signal: work.ends,
    });

    if (ended.impId === null) {
      throw new Error('impd did not say which imp it changed');
    }

    return { kind: 'ended', result: await work.readResult(ended.impId, work.ends, ended) };
  } catch (error) {
    if (work.ends.aborted && !(error instanceof OperationError)) {
      return { kind: 'pending', operationID: changed.operationID };
    }

    throw error;
  }
}
