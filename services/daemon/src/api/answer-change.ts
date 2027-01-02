import { toSettledResult } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import { isStoredEnd } from '../core/errors/build-stored-end-refusal';
import type { Begun } from '../core/events/types';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { Changed } from './types';

type Failure = Pick<Refused, 'code' | 'message'>;

interface AnswerOptions {
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
  readonly waitSeconds: number;

  // when the call came in: a wait for the imp's turn counts towards the seconds
  readonly calledAtMs: number;

  // an error in the words of the API
  readonly showFailure: (error: unknown) => Failure;

  // takes each error of stored work, also when the caller was answered before it
  readonly logFailure: (error: unknown) => void;
}

// The answer of a call that changes an imp. A failure before any work was stored is the call's own
// error, and one after it is how the operation ended.
export async function answerChange<T, Result>(
  options: AnswerOptions,
  begun: Begun<T> | Refused,
  show: (value: T) => Promise<Result | Refused>,
): Promise<Changed<Result> | Refused> {
  if (isRefused(begun)) {
    return begun;
  }

  const operationID = begun.operationID;
  const ended = settleWork(options, begun);
  const isOver = operationID === null || begun.isOver === true;
  const outcome = isOver ? await ended : await waitForEnd(options, ended);

  if (outcome === null) {
    return { operationID, state: 'running', result: null, error: null };
  }

  if (outcome.status === 'rejected') {
    const failure = options.showFailure(outcome.reason);

    if (operationID === null || isUnsettled(failure)) {
      throw outcome.reason;
    }

    return buildFailedAnswer(operationID, failure);
  }

  const value = outcome.value;

  if (isRefused(value)) {
    return operationID === null || (isUnsettled(value) && !isStoredEnd(value))
      ? value
      : buildFailedAnswer(operationID, value);
  }

  const result = await show(value);

  return isRefused(result) ? result : { operationID, state: 'succeeded', result, error: null };
}

async function settleWork<T>(options: AnswerOptions, begun: Begun<T>) {
  const outcome = await toSettledResult(begun.ended);

  if (outcome.status === 'rejected' && begun.operationID !== null) {
    options.logFailure(outcome.reason);
  }

  return outcome;
}

async function waitForEnd<T>(options: AnswerOptions, ended: Promise<T>): Promise<T | null> {
  const endsAtMs = options.calledAtMs + Math.min(25, options.waitSeconds) * 1000;
  const leftMs = endsAtMs - options.clock.now();

  if (leftMs <= 0) {
    return null;
  }

  const timeout = Promise.withResolvers<null>();

  const cancel = options.clock.schedule(() => {
    timeout.resolve(null);
  }, leftMs);

  try {
    return await Promise.race([ended, timeout.promise]);
  } finally {
    cancel();
  }
}

// impd is stopping, and settles the work at its next start, so it has not failed yet
function isUnsettled(failure: Failure): boolean {
  return failure.code === 'SERVICE_UNAVAILABLE';
}

function buildFailedAnswer(operationID: string, failure: Failure): Changed<never> {
  const code = failure.code;
  const terminal = code === 'CANCELLED' ? 'cancelled' : 'failed';
  const state = code === 'PARKED' ? 'parked' : terminal;

  return { operationID, state, result: null, error: { code, message: failure.message } };
}
