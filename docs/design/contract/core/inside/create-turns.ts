import { AsyncLocalStorage } from 'node:async_hooks';

type Work<T> = () => Promise<T>;

// one caller at a time for each imp
export interface Turns {
  // Waits. Throws at once inside a turn or a transaction, also when the other imp is free.
  readonly runInTurn: <T>(id: string, work: Work<T>) => Promise<T>;

  // Never waits: "busy" when somebody has the imp. Throws inside a transaction.
  readonly tryRunInTurn: <T>(id: string, work: Work<T>) => Promise<T | 'busy'>;
  readonly isTaken: (id: string) => boolean;

  // How many turns have begun for the imp. Another number after a read means that a stop may have
  // come and gone in between.
  readonly readCount: (id: string) => number;

  // The head of the memory queue. Throws inside another grant, which would wait for itself, and
  // inside a transaction.
  readonly runInGrant: <T>(work: Work<T>) => Promise<T>;

  // for work that goes on after its caller: throws inside a turn, a transaction or a grant
  readonly requireOutside: () => void;
  readonly runInTransaction: <T>(work: Work<T>) => Promise<T>;

  // for a read with no trx: throws inside a transaction, which it would wait for
  readonly requireNoTransaction: () => void;

  // for the core's calls to listeners: what they start belongs to no turn
  readonly runOutside: <T>(work: () => T) => T;
}

type ScopeKind = 'turn' | 'transaction' | 'grant';

interface Scope {
  readonly kind: ScopeKind;
  readonly outer: Scope | undefined;
  isOver: boolean;
}

export function createTurns(): Turns {
  const last = new Map<string, Promise<unknown>>();
  const counts = new Map<string, number>();
  const scopes = new AsyncLocalStorage<Scope>();

  // looks through every scope around it, since work begun in one that ended may be awaited further out
  const isInside = (kind?: ScopeKind): boolean => {
    for (let scope = scopes.getStore(); scope !== undefined; scope = scope.outer) {
      if (!scope.isOver && (kind === undefined || scope.kind === kind)) {
        return true;
      }
    }

    return false;
  };

  const runInScope = async <T>(kind: ScopeKind, work: Work<T>): Promise<T> => {
    const scope: Scope = { kind, outer: scopes.getStore(), isOver: false };

    try {
      return await scopes.run(scope, work);
    } finally {
      scope.isOver = true;
    }
  };

  const requireNoTransaction = () => {
    if (isInside('transaction')) {
      throw new Error('a transaction is open: give this call its trx, or make it afterwards');
    }
  };

  const runNext = async <T>(id: string, work: Work<T>): Promise<T> => {
    const before = last.get(id);

    const waitAndRun = async () => {
      await Promise.allSettled([before]);

      counts.set(id, (counts.get(id) ?? 0) + 1);

      return runInScope('turn', work);
    };

    const mine = waitAndRun();

    last.set(id, mine);

    try {
      return await mine;
    } finally {
      if (last.get(id) === mine) {
        last.delete(id);
      }
    }
  };

  return {
    runInTurn: async (id, work) => {
      if (isInside()) {
        throw new Error('a turn or a transaction is open: finish it before you wait for an imp');
      }

      const result = await runNext(id, work);

      return result;
    },
    tryRunInTurn: async (id, work) => {
      requireNoTransaction();

      if (last.has(id)) {
        return 'busy';
      }

      const result = await runNext(id, work);

      return result;
    },
    isTaken: (id) => last.has(id),
    readCount: (id) => counts.get(id) ?? 0,
    runInGrant: async (work) => {
      requireNoTransaction();

      if (isInside('grant')) {
        throw new Error("memory is being granted: a hook of a victim can't start an imp");
      }

      const result = await runInScope('grant', work);

      return result;
    },
    requireOutside: () => {
      if (isInside()) {
        throw new Error('a turn, a transaction or a grant is open: finish it first');
      }
    },
    runInTransaction: async (work) => {
      requireNoTransaction();

      const result = await runInScope('transaction', work);

      return result;
    },
    requireNoTransaction,
    runOutside: (work) => scopes.exit(work),
  };
}
