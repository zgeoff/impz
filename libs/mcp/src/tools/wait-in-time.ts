import type { Changed, Operation } from '@impz/api';
import { ORPCError, OperationError, waitForOperation } from '@impz/client';
import type { ToolContext } from './define-tool';

// many MCP clients give up on a call after a minute
const WAIT_MS = 50_000;

type WaitContext = Readonly<Pick<ToolContext, 'client' | 'after' | 'waitSignal'>>;

type ReadResult<T> = (impID: string, signal: AbortSignal, ended: Operation) => Promise<T>;

// Returns what a change made, through `readResult` when it ended after the answer to its call, and
// null when it has not ended 50 s after the call began. Once impd has answered, a cancel and the
// server's stop end the wait too. Throws when the change failed.
export async function waitInTime<T, R>(
  context: WaitContext,
  answer: Promise<Changed<T>>,
  readResult: ReadResult<R>,
): Promise<T | R | null> {
  const timeout = new AbortController();

  const over = Promise.withResolvers<null>();

  const cancel = context.after(WAIT_MS, () => {
    timeout.abort();
    over.resolve(null);
  });

  const ends = AbortSignal.any([context.waitSignal, timeout.signal]);

  try {
    return await Promise.race([followChange(context, answer, { readResult, ends }), over.promise]);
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
): Promise<T | R | null> {
  const changed = await answer;

  if (changed.result !== null) {
    return changed.result;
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

    return await work.readResult(ended.impId, work.ends, ended);
  } catch (error) {
    if (work.ends.aborted && !(error instanceof OperationError)) {
      return null;
    }

    throw error;
  }
}
