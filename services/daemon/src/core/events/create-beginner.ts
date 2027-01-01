import { AsyncLocalStorage } from 'node:async_hooks';
import { ERROR_STATUS_MAP } from '@impz/api';
import type { PrincipalId } from '@impz/api';
import { toSettledResult } from '@zgeoff/std';
import { ImpdError } from '../../platform/errors/impd-error';
import { isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import { requireOutsideTransaction } from '../tables/require-outside-transaction';
import type { Begun } from './types';

interface Listening {
  readonly startedBy: Readonly<PrincipalId>;
  readonly note: (operationID: string) => void;
  isOver: boolean;
}

// how a caller's work ended, with a failure in the words of the API
type WorkOutcome =
  | { readonly state: 'succeeded' }
  | { readonly state: 'failed'; readonly code: string; readonly message: string };

// how work stands that a caller asked for
type WorkState = { readonly state: 'running' } | (WorkOutcome & { readonly endedAtMs: number });

// The ends that stay known. An older one reads as its first operation ended.
const KEPT_ENDS = 1000;

export type Beginner = ReturnType<typeof createBeginner>;

// answering a caller with the first operation that its work stores
export function createBeginner(now: () => number) {
  const listening = new AsyncLocalStorage<Listening>();

  // the work that still runs, and how the latest work ended, by the first operation that it stored
  const running = new Map<string, Promise<void>>();
  const ends = new Map<string, WorkState>();

  // a timer that the work left behind must not store anything in the caller's name
  const findListening = () => {
    const current = listening.getStore();

    return current?.isOver === true ? undefined : current;
  };

  const trackWork = (operationID: string, ended: Promise<unknown>) => {
    const finish = async () => {
      const outcome = await toSettledResult(ended);

      running.delete(operationID);
      ends.set(operationID, { ...toWorkOutcome(outcome), endedAtMs: now() });

      const [oldest] = ends.keys();

      if (ends.size > KEPT_ENDS && oldest !== undefined) {
        ends.delete(oldest);
      }
    };

    running.set(operationID, finish());
  };

  return {
    // Answers once the work has stored its first operation, or has ended without one. The work goes
    // on when nobody waits for it.
    begin: async <T>(
      startedBy: Readonly<PrincipalId>,
      work: () => Promise<T | Refused>,
    ): Promise<Begun<T> | Refused> => {
      requireOutsideTransaction();

      const stored = Promise.withResolvers<string>();
      const scope: Listening = { startedBy, note: stored.resolve, isOver: false };

      const ended = listening.run(scope, async () => {
        try {
          return await work();
        } finally {
          scope.isOver = true;
        }
      });

      const waitForStored = async () => ({ operationID: await stored.promise }) as const;
      const waitForAnswer = async () => ({ answer: await ended }) as const;

      const first = await Promise.race([waitForStored(), waitForAnswer()]);

      if ('operationID' in first) {
        trackWork(first.operationID, ended);

        return { operationID: first.operationID, ended };
      }

      return isRefused(first.answer) ? first.answer : { operationID: null, ended };
    },

    // For work on another imp, such as the sleep of one that makes room: `begin` doesn't hear of it,
    // and nobody asked for it.
    runApart: <T>(work: () => T): T => listening.exit(work),

    // who asked for the operation that is being stored; null when nobody did
    readStarter: (): Readonly<PrincipalId> | null => findListening()?.startedBy ?? null,

    // Call it once the transaction that stored the operation has committed.
    noteStored: (operationID: string): void => {
      findListening()?.note(operationID);
    },

    // How the work stands that stored this operation first, which can differ from the operation: a
    // wake whose memory doesn't load fails, and the work goes on to a cold boot. Null for work that
    // this run of impd didn't begin.
    readWork: (operationID: string): WorkState | null =>
      running.has(operationID) ? { state: 'running' } : (ends.get(operationID) ?? null),

    // resolves once the work that stored this operation first has ended
    waitForWork: async (operationID: string): Promise<void> => {
      await running.get(operationID);
    },
  };
}

function toWorkOutcome(outcome: PromiseSettledResult<unknown>): WorkOutcome {
  if (outcome.status === 'rejected') {
    return toFailure(outcome.reason);
  }

  const value = outcome.value;

  return isRefused(value)
    ? { state: 'failed', code: value.code, message: value.message }
    : { state: 'succeeded' };
}

// an error that the API has no code for says nothing of itself to a caller
function toFailure(error: unknown): WorkOutcome {
  if (error instanceof ImpdError && Object.hasOwn(ERROR_STATUS_MAP, String(error.code))) {
    return { state: 'failed', code: String(error.code), message: error.message };
  }

  return { state: 'failed', code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' };
}
