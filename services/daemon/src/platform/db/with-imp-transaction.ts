import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'kysely';
import type { Transaction } from 'kysely';
import invariant from 'tiny-invariant';
import type { DB } from './db';
import {
  buildImpRollback,
  commitImpWrites,
  publishAfterCommit,
  requireSameDatabase,
} from './observe-imp-writes';
import type { ImpDatabase } from './open-database';

export type ImpTransaction = Transaction<DB>;

// Each write that appends an event runs here: the readers of the log learn of the event only
// once its row is committed. `at` is impd's clock once the transaction holds the database, the time
// of its events; a read taken while another transaction holds it would be stale.
export async function withImpTransaction<T>(
  db: ImpDatabase,
  run: (trx: ImpTransaction, at: number) => Promise<T>,
): Promise<T> {
  const result = await commitImpWrites(db, (trx) => run(trx, db.log.now()));

  db.log.changes.notify();

  return result;
}

const JOINED = Symbol('joined transaction');

export interface JoinedTransaction {
  readonly [JOINED]: true;
}

interface WriteScope {
  readonly token: JoinedTransaction;
  readonly trx: ImpTransaction;
  isOpen: boolean;
  pending: Promise<unknown> | null;
}

const writes = new AsyncLocalStorage<WriteScope>();

function requireScope(token: JoinedTransaction) {
  const scope = writes.getStore();

  invariant(
    scope?.isOpen === true && scope.token === token,
    'The write is outside its active callback.',
  );

  return scope;
}

export function publishJoined(token: JoinedTransaction, publish: () => void) {
  publishAfterCommit(requireScope(token).trx, publish);
}

// A hook receives no connection or query builder. Only a feature transaction may join its work.
export async function joinImpTransaction<T>(
  db: ImpDatabase,
  token: JoinedTransaction,
  work: (trx: ImpTransaction) => Promise<T>,
): Promise<T> {
  const scope = requireScope(token);

  requireSameDatabase(scope.trx, db);
  invariant(scope.pending === null, 'A hook must await its previous transaction.');

  const task = runSavepoint(scope.trx, () => work(scope.trx));

  scope.pending = task;

  try {
    return await task;
  } finally {
    scope.pending = null;
  }
}

// Revoke the hook before another writer starts, including on failure. Drain a detached write
// inside the failed savepoint so it cannot finish in the next writer's transaction.
export function withImpSavepoint<T>(
  trx: ImpTransaction,
  write: (token: JoinedTransaction) => Promise<T>,
): Promise<T> {
  return runSavepoint(trx, async () => {
    const scope: WriteScope = { token: { [JOINED]: true }, trx, isOpen: true, pending: null };

    try {
      const written = await writes.run(scope, () => write(scope.token));

      invariant(scope.pending === null, 'A hook returned with an unfinished transaction.');

      return written;
    } finally {
      scope.isOpen = false;

      await scope.pending;
    }
  });
}

async function runSavepoint<T>(trx: ImpTransaction, work: () => Promise<T>): Promise<T> {
  const rollback = buildImpRollback(trx);

  await sql`savepoint feature_rows`.execute(trx);

  try {
    return await work();
  } catch (error) {
    rollback();

    await sql`rollback to feature_rows`.execute(trx);

    throw error;
  } finally {
    await sql`release feature_rows`.execute(trx);
  }
}
