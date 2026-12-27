import { AsyncLocalStorage } from 'node:async_hooks';
import { requireOutsideTransaction } from '../tables/require-outside-transaction';
import { createTurnQueue } from './create-turn-queue';

interface Scope {
  readonly id: string;
  readonly outer: Scope | undefined;
  isOver: boolean;
}

export function createTurns(reportWait: (held: string, requested: string) => void) {
  const mutex = createTurnQueue();

  const scopes = new AsyncLocalStorage<Scope>();

  const runHeld = async <T>(id: string, work: () => Promise<T>): Promise<T> => {
    const scope: Scope = { id, outer: scopes.getStore(), isOver: false };

    try {
      return await scopes.run(scope, work);
    } finally {
      scope.isOver = true;
    }
  };

  const withImp = <T>(
    id: string,
    work: () => Promise<T>,
    signal?: AbortSignal,
    together: readonly string[] = [],
  ): Promise<T> => {
    requireOutsideTransaction();

    for (let scope = scopes.getStore(); scope !== undefined; scope = scope.outer) {
      if (!scope.isOver) {
        reportWait(scope.id, id);
        break;
      }
    }

    if (together.length === 0) {
      return mutex.runExclusive(id, () => runHeld(id, work), signal);
    }

    const ids = [...new Set([id, ...together])].toSorted();

    const takeNext = (index: number): Promise<T> => {
      const next = ids[index];

      return next === undefined
        ? runHeld(id, work)
        : mutex.runExclusive(next, () => takeNext(index + 1), signal);
    };

    return takeNext(0);
  };

  return {
    withImp,
    tryWithImp: <T>(id: string, work: () => Promise<T>) => {
      requireOutsideTransaction();

      return mutex.tryRunExclusive(id, () => runHeld(id, work));
    },
    observe: mutex.observe,
    invalidate: mutex.invalidate,
    requireOutsideTransaction,
    isTaken: mutex.isLocked,
    countQueued: mutex.countQueued,
    waitForAll: () => {
      requireOutsideTransaction();

      return mutex.waitForAll();
    },
  };
}
