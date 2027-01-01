import { AsyncLocalStorage } from 'node:async_hooks';
import type { TryResult } from '@impz/shared/limits/keyed-mutex';
import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';
import { requireOutsideTransaction } from '../tables/require-outside-transaction';
import type { ClaimToken } from '../write-imp/claim';
import { HOLD, recordTurns } from './constants';
import { createTurnQueue } from './create-turn-queue';
import type { HeldRecord } from './types';

interface Scope {
  readonly id: string;
  readonly outer: Scope | undefined;
  readonly commits: Set<Promise<void>>;
  isOver: boolean;
}

interface TakeTurn {
  readonly isShutdown?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly together?: readonly string[];
}

export type Turns = ReturnType<typeof createTurns>;

export function createTurns(reportWait: (held: string, requested: string) => void) {
  const mutex = createTurnQueue();

  const scopes = new AsyncLocalStorage<Scope>();

  let closed: Error | undefined;

  const requireAdmission = (): void => {
    if (closed !== undefined) {
      throw closed;
    }
  };

  const runHeld = async <T>(id: string, work: () => Promise<T>): Promise<T> => {
    const scope: Scope = {
      id,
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

  const checkWait = (id: string) => {
    for (let scope = scopes.getStore(); scope !== undefined; scope = scope.outer) {
      if (!scope.isOver) {
        reportWait(scope.id, id);
      }

      invariant(scope.isOver, `nested wait for imp ${id} while holding ${scope.id}`);
    }
  };

  const withImp = <T>(id: string, work: () => Promise<T>, options: TakeTurn = {}): Promise<T> => {
    requireOutsideTransaction();

    const findRefusal = () => (options.isShutdown === true ? undefined : closed);
    const refusal = findRefusal();

    if (refusal !== undefined) {
      return Promise.reject(refusal);
    }

    const signal = options.signal;
    const together = options.together ?? [];

    checkWait(id);

    // checked again, because a call can wait for its turn past the end of admission
    const runAdmitted = (): Promise<T> => {
      const late = findRefusal();

      return late === undefined ? runHeld(id, work) : Promise.reject(late);
    };

    if (together.length === 0) {
      return mutex.runExclusive(id, runAdmitted, signal);
    }

    const ids = [...new Set([id, ...together])].toSorted();

    const takeNext = (index: number): Promise<T> => {
      const next = ids[index];

      return next === undefined
        ? runAdmitted()
        : mutex.runExclusive(next, () => takeNext(index + 1), signal);
    };

    return takeNext(0);
  };

  return {
    stopAdmission: (reason: Error) => {
      closed ??= reason;
    },
    requireAdmission,
    withImp,
    withRecord: async <T>(
      imp: ImpRecord,
      action: (held: HeldRecord) => Promise<T>,
      claimToken?: ClaimToken,
    ): Promise<T> => {
      const scope = scopes.getStore();

      invariant(
        scope !== undefined && !scope.isOver && scope.id === imp.id,
        `imp ${imp.id} needs its own active turn`,
      );

      const hold = {};

      recordTurns.set(hold, {
        owns: (id) => !scope.isOver && id === scope.id && hasScope(scopes.getStore(), scope),
        commits: scope.commits,
        claimToken,
      });

      try {
        return await action({ ...imp, [HOLD]: hold });
      } finally {
        recordTurns.delete(hold);
      }
    },
    tryWithImp: <T>(id: string, work: () => Promise<T>, repair = false): Promise<TryResult<T>> => {
      requireOutsideTransaction();

      if (closed !== undefined) {
        return Promise.resolve({ ran: false } as const);
      }

      return mutex.tryRunExclusive(id, () => runHeld(id, work), repair);
    },
    observe: (id: string, activity = false) => {
      requireAdmission();

      const observation = mutex.observe(id, activity);

      return {
        end: observation.end,
        findRepair: observation.findRepair,
        isFree: () => {
          requireAdmission();

          return observation.isFree();
        },
      };
    },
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
