import { toSettledResult } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { Begun, Changed } from './types';

interface AnswerOptions {
  readonly clock: Pick<Clock, 'schedule'>;
  readonly waitSeconds: number;
}

export async function answerChange<T, Result>(
  options: AnswerOptions,
  begun: Begun<T> | Refused,
  show: (value: T) => Promise<Result>,
): Promise<Changed<Result> | Refused> {
  if (isRefused(begun)) {
    return begun;
  }

  const operationID = begun.operationID;
  const ended = toSettledResult(begun.ended);
  const outcome = operationID === null ? await ended : await waitForEnd(options, ended);

  if (outcome === null) {
    return { operationID, state: 'running', result: null, error: null };
  }

  if (outcome.status === 'rejected') {
    throw outcome.reason;
  }

  if (isRefused(outcome.value)) {
    if (operationID === null) {
      return outcome.value;
    }

    const code = outcome.value.code;
    const message = outcome.value.message;
    const terminal = code === 'CANCELLED' ? 'cancelled' : 'failed';
    const state = code === 'PARKED' ? 'parked' : terminal;

    return { operationID, state, result: null, error: { code, message } };
  }

  return { operationID, state: 'succeeded', result: await show(outcome.value), error: null };
}

async function waitForEnd<T>(options: AnswerOptions, ended: Promise<T>): Promise<T | null> {
  if (options.waitSeconds <= 0) {
    return null;
  }

  const timeout = Promise.withResolvers<null>();

  const cancel = options.clock.schedule(
    () => {
      timeout.resolve(null);
    },
    Math.min(25, options.waitSeconds) * 1000,
  );

  try {
    return await Promise.race([ended, timeout.promise]);
  } finally {
    cancel();
  }
}
