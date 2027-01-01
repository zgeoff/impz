import { AsyncLocalStorage } from 'node:async_hooks';
import type { PrincipalId } from '@impz/api';
import { toSettledResult } from '@zgeoff/std';
import { isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import { requireOutsideTransaction } from '../tables/require-outside-transaction';
import type { Begun } from './types';

interface Listening {
  readonly startedBy: Readonly<PrincipalId>;
  readonly note: (operationID: string) => void;
  isOver: boolean;
}

export type Beginner = ReturnType<typeof createBeginner>;

// answering a caller with the first operation that its work stores
export function createBeginner() {
  const listening = new AsyncLocalStorage<Listening>();

  // the work that still runs, by the first operation that it stored
  const running = new Map<string, Promise<void>>();

  // a timer that the work left behind must not store anything in the caller's name
  const findListening = () => {
    const current = listening.getStore();

    return current?.isOver === true ? undefined : current;
  };

  const trackWork = (operationID: string, ended: Promise<unknown>) => {
    const forget = async () => {
      await toSettledResult(ended);

      running.delete(operationID);
    };

    running.set(operationID, forget());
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

    // who asked for the operation that is being stored; null when nobody did
    readStarter: (): Readonly<PrincipalId> | null => findListening()?.startedBy ?? null,

    // Call it once the transaction that stored the operation has committed.
    noteStored: (operationID: string): void => {
      findListening()?.note(operationID);
    },

    // Resolves once the work that stored this operation first has ended. That can be later than the
    // operation: a start writes the imp as running after its boot, and boots cold after a wake that
    // failed.
    waitForWork: async (operationID: string): Promise<void> => {
      await running.get(operationID);
    },
  };
}
