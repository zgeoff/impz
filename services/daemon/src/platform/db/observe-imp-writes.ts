import type { ImpDatabase, ImpQueries } from './open-database';
import type { ImpTransaction } from './with-imp-transaction';

type Publish = () => void;

type AtCommit = () => Publish;

type Finish = () => Promise<AtCommit>;

type Observe = (trx: ImpTransaction, id: string) => Promise<Finish>;

const observers = new WeakMap<ImpDatabase['log'], Set<Observe>>();
const pending = new WeakMap<ImpQueries, (id: string) => Promise<void>>();

export function observeImpWrites(db: ImpDatabase, observe: Observe) {
  const listeners = observers.get(db.log) ?? new Set<Observe>();

  observers.set(db.log, listeners);
  listeners.add(observe);
}

// Capture only the first write to each imp. The last write can be in a different part of the step.
export function captureImpBefore(db: ImpQueries, id: string) {
  return pending.get(db)?.(id);
}

// A standalone write and a durable step can use the same writer. Never nest a transaction.
export function writeObservedImp<T>(
  db: ImpDatabase | ImpTransaction,
  id: string,
  run: (conn: ImpQueries) => Promise<T>,
): Promise<T> {
  const write = async (trx: ImpTransaction) => {
    await captureImpBefore(trx, id);

    return run(trx);
  };

  if ('log' in db) {
    return observers.has(db.log) ? commitImpWrites(db, write) : run(db);
  }

  return write(db);
}

// Durable work signals its own event log after this returns.
export async function commitImpWrites<T>(
  db: ImpDatabase,
  run: (trx: ImpTransaction) => Promise<T>,
): Promise<T> {
  const atCommit: AtCommit[] = [];

  const result = await db.transaction().execute(async (trx) => {
    const listeners = observers.get(db.log);

    if (listeners === undefined || listeners.size === 0) {
      return run(trx);
    }

    const captures = new Map<string, Promise<Finish[]>>();

    pending.set(trx, async (id) => {
      const capture =
        captures.get(id) ?? Promise.all([...listeners].map((observe) => observe(trx, id)));

      captures.set(id, capture);

      await capture;
    });

    try {
      const answer = await run(trx);

      for (const capture of captures.values()) {
        for (const finish of await capture) {
          const prepare = await finish();

          atCommit.push(prepare);
        }
      }

      return answer;
    } finally {
      pending.delete(trx);
    }
  });

  // Freeze membership for the whole commit before a listener can subscribe another one.
  const publish = atCommit.map((prepare) => prepare());

  for (const notify of publish) {
    notify();
  }

  return result;
}
