import { AsyncLocalStorage } from 'node:async_hooks';
import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';
import { requireOutsideTransaction } from '../tables/require-outside-transaction';
import { HOLD, recordTurns } from './constants';
import { createTurnQueue } from './create-turn-queue';
import type { ForkSource, HeldRecord } from './types';

interface Scope {
  readonly id: string;
  readonly creating: boolean;
  readonly outer: Scope | undefined;
  readonly commits: Set<Promise<void>>;
  isOver: boolean;
}

interface TakeTurn {
  readonly signal?: AbortSignal | undefined;
  readonly together?: readonly string[];
  readonly creating?: boolean;
  readonly fork?: ForkSource | undefined;
}

export function createTurns(reportWait: (held: string, requested: string) => void) {
  const mutex = createTurnQueue();

  const scopes = new AsyncLocalStorage<Scope>();

  const runHeld = async <T>(id: string, work: () => Promise<T>, creating = false): Promise<T> => {
    const scope: Scope = {
      id,
      creating,
      outer: scopes.getStore(),
      commits: new Set(),
      isOver: false,
    };

    try {
      return await scopes.run(scope, work);
    } finally {
      scope.isOver = true;

      if (scope.commits.size > 0) {
        await Promise.all(scope.commits);
      }
    }
  };

  const checkWait = (id: string, fork?: ForkSource) => {
    for (let scope = scopes.getStore(); scope !== undefined; scope = scope.outer) {
      if (scope.isOver) {
        continue;
      }

      const isForkSource =
        (fork?.kind === 'disk' || fork?.kind === 'memory') &&
        id === fork.sourceID &&
        scope.creating &&
        scope.id === fork.destinationID &&
        scope.id !== id;

      if (!isForkSource) {
        reportWait(scope.id, id);
      }

      invariant(isForkSource, `nested wait for imp ${id} while holding ${scope.id}`);
    }
  };

  const withImp = <T>(id: string, work: () => Promise<T>, options: TakeTurn = {}): Promise<T> => {
    requireOutsideTransaction();

    const signal = options.signal;
    const together = options.together ?? [];
    const fork = together.length === 0 && options.creating !== true ? options.fork : undefined;

    checkWait(id, fork);

    if (together.length === 0) {
      return mutex.runExclusive(id, () => runHeld(id, work, options.creating), signal);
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
    withRecord: async <T>(imp: ImpRecord, action: (held: HeldRecord) => Promise<T>): Promise<T> => {
      const scope = scopes.getStore();

      invariant(
        scope !== undefined && !scope.isOver && scope.id === imp.id,
        `imp ${imp.id} needs its own active turn`,
      );

      const hold = {};

      recordTurns.set(hold, {
        owns: (id) => !scope.isOver && id === scope.id && hasScope(scopes.getStore(), scope),
        commits: scope.commits,
      });

      try {
        return await action({ ...imp, [HOLD]: hold });
      } finally {
        recordTurns.delete(hold);
      }
    },
    tryWithImp: <T>(id: string, work: () => Promise<T>) => {
      requireOutsideTransaction();

      return mutex.tryRunExclusive(id, () => runHeld(id, work));
    },
    observe: mutex.observe,
    invalidate: mutex.invalidate,
    requireOutsideTransaction,
    checkWait,
    isTaken: mutex.isLocked,
    countQueued: mutex.countQueued,
    waitForAll: () => {
      requireOutsideTransaction();
      checkWait('all imps');

      return mutex.waitForAll();
    },
  };
}

function hasScope(current: Scope | undefined, owner: Scope): boolean {
  for (let scope = current; scope !== undefined; scope = scope.outer) {
    if (scope === owner) {
      return true;
    }
  }

  return false;
}
