import type { ImpEventLog } from './create-imp-event-log';
import type { ImpLogEntry } from './imp-log-entry';
import type { ImpDatabase, ImpQueries } from './open-database';
import type { ImpTransaction } from './with-imp-transaction';

type Publish = () => void;

type AtCommit = () => Publish;

type Finish = () => Promise<AtCommit>;

type Observe = (trx: ImpTransaction, id: string) => Promise<Finish>;

const observers = new WeakMap<ImpDatabase['log'], Set<Observe>>();

interface Pending {
  readonly trx: ImpTransaction;
  readonly log: ImpDatabase['log'];
  readonly captures: Map<string, Promise<Finish[]>>;
  readonly afterCommit: Set<Publish>;
}

const pending = new WeakMap<ImpQueries, Pending>();

export function observeImpWrites(db: ImpDatabase, observe: Observe) {
  const listeners = observers.get(db.log) ?? new Set<Observe>();

  observers.set(db.log, listeners);
  listeners.add(observe);
}

function requirePending(trx: ImpTransaction) {
  const changes = pending.get(trx);

  if (changes === undefined) {
    throw new Error('Feature writes require an imp transaction');
  }

  return changes;
}

export function publishAfterCommit(trx: ImpTransaction, publish: Publish) {
  requirePending(trx).afterCommit.add(publish);
}

// what the core adds to the row of an entry
export function readCorePart(db: ImpQueries, entry: Readonly<ImpLogEntry>): Promise<object | null> {
  const changes = pending.get(db);

  return changes !== undefined && isImpEventLog(changes.log)
    ? changes.log.readCorePart(changes.trx, entry)
    : Promise.resolve(null);
}

// The core's followers hear of a row after its commit.
export function publishCoreEvent(db: ImpQueries) {
  const changes = pending.get(db);

  if (changes !== undefined && isImpEventLog(changes.log)) {
    changes.afterCommit.add(changes.log.coreEvents.publish);
  }
}

// `platform` knows of a log only what every database needs of one.
function isImpEventLog(log: ImpDatabase['log']): log is ImpEventLog {
  return 'readCorePart' in log && 'coreEvents' in log;
}

export function requireSameDatabase(trx: ImpTransaction, db: ImpDatabase) {
  if (requirePending(trx).log !== db.log) {
    throw new Error('Expected a transaction from this database.');
  }
}

// Rollback also discards callbacks and before-images first queued in the savepoint.
export function buildImpRollback(trx: ImpTransaction) {
  const changes = requirePending(trx);
  const captures = changes.captures;
  const afterCommit = changes.afterCommit;

  const ids = new Set(captures.keys());
  const callbacks = new Set(afterCommit);

  return () => {
    for (const id of captures.keys()) {
      if (!ids.has(id)) {
        captures.delete(id);
      }
    }

    for (const publish of afterCommit) {
      if (!callbacks.has(publish)) {
        afterCommit.delete(publish);
      }
    }
  };
}

// Capture only the first write to each imp. The last write can be in a different part of the step.
export async function captureImpBefore(db: ImpQueries, id: string) {
  const changes = pending.get(db);
  const listeners = changes && observers.get(changes.log);

  if (changes === undefined || listeners === undefined || listeners.size === 0) {
    return;
  }

  const capture =
    changes.captures.get(id) ??
    Promise.all([...listeners].map((observe) => observe(changes.trx, id)));

  changes.captures.set(id, capture);

  await capture;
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
  db: Pick<ImpDatabase, 'transaction' | 'log'>,
  run: (trx: ImpTransaction) => Promise<T>,
): Promise<T> {
  const atCommit: AtCommit[] = [];

  const afterCommit = new Set<Publish>();

  const result = await db.transaction().execute(async (trx) => {
    const captures = new Map<string, Promise<Finish[]>>();

    pending.set(trx, { trx, log: db.log, captures, afterCommit });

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

  for (const publishChange of afterCommit) {
    publishChange();
  }

  return result;
}
