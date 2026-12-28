import { AsyncLocalStorage } from 'node:async_hooks';
import invariant from 'tiny-invariant';
import { publishAfterCommit } from '../../platform/db/observe-imp-writes';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import { joinImpTransaction, withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction, JoinedTransaction } from '../../platform/db/with-imp-transaction';
import type { Imp } from '../write-imp/imp';
import { readSendingTicket } from '../write-imp/read-sending-ticket';
import { isRefused } from './refused';
import type { Refused } from './refused';
import {
  requireActiveTransaction,
  requireOutsideTransaction,
  runInTransaction,
} from './require-outside-transaction';
import type { ImpID } from './types';

const OPEN = Symbol('transaction');
const WRITABLE = Symbol('write proof');

export interface Trx {
  readonly [OPEN]: true;
}

export interface WritableImp extends Imp {
  readonly [WRITABLE]: true;
}

export interface Transaction {
  readonly markMutation: () => void;
  readonly checkTickets: () => Promise<void>;
  readonly markEvent: () => void;
  readonly db: ImpTransaction;
  readonly atMs: number;
  readonly issue: (imp: Imp, ticket: string | null) => WritableImp;
  readonly requireProof: (proof: WritableImp) => ImpID;
  readonly revoke: (id: ImpID) => void;
}

export type Transactions = ReturnType<typeof createTransactions>;

class RollbackError extends Error {
  override name = 'RollbackError';

  readonly refusal: Refused;

  constructor(refusal: Refused) {
    super(refusal.message);

    this.refusal = refusal;
  }
}

export function createTransactions(db: ImpDatabase) {
  const changes = db.log.coreEvents;

  const writing = new AsyncLocalStorage<{ isOpen: boolean; didMutate: boolean }>();
  const failures = new WeakMap<Trx, unknown>();

  const markMutation = () => {
    const active = writing.getStore();

    invariant(active?.isOpen === true, 'Expected a live write.');

    active.didMutate = true;
  };

  const live = new WeakMap<Trx, Transaction>();
  const tails = new WeakMap<Trx, Promise<void>>();

  const requireOpen = (trx: Trx) => {
    requireActiveTransaction(trx);

    const active = live.get(trx);

    invariant(active, 'Expected a live transaction from this database.');

    return active;
  };

  const read = (trx?: Trx): ImpQueries => {
    if (trx !== undefined) {
      return requireOpen(trx).db;
    }

    requireOutsideTransaction();

    return db;
  };

  const write = async <T>(trx: Trx, work: (current: Transaction) => Promise<T>): Promise<T> => {
    requireOpen(trx);
    invariant(writing.getStore()?.isOpen !== true, 'A write check cannot start another write.');

    const previous = tails.get(trx);
    const done = Promise.withResolvers<void>();

    tails.set(trx, done.promise);

    const active = { isOpen: true, didMutate: false };

    try {
      await previous;

      return await writing.run(active, () => work(requireOpen(trx)));
    } catch (error) {
      if (active.didMutate) {
        failures.set(trx, error);
      }

      throw error;
    } finally {
      active.isOpen = false;

      done.resolve();

      if (tails.get(trx) === done.promise) {
        tails.delete(trx);
      }
    }
  };

  const transact = async <T>(
    work: (trx: Trx, atMs: number) => Promise<T | Refused>,
    joined?: JoinedTransaction,
  ): Promise<T | Refused> => {
    requireOutsideTransaction();

    try {
      let didAppend = false;

      const runWork = async (connection: ImpTransaction, atMs: number) => {
        const trx: Trx = { [OPEN]: true };

        live.set(
          trx,
          createTransaction(connection, atMs, markMutation, () => {
            didAppend = true;
          }),
        );

        try {
          const result = await runInTransaction(trx, () => work(trx, atMs));

          invariant(!tails.has(trx), 'A transaction ended with an unfinished write.');

          if (failures.has(trx)) {
            throw failures.get(trx);
          }

          if (isRefused(result)) {
            throw new RollbackError(result);
          }

          if (didAppend && joined !== undefined) {
            publishAfterCommit(connection, changes.publish);
          }

          return result;
        } finally {
          live.delete(trx);

          await tails.get(trx);
        }
      };

      const answer =
        joined === undefined
          ? await withImpTransaction(db, runWork)
          : await joinImpTransaction(db, joined, (connection) => runWork(connection, db.log.now()));

      if (didAppend && joined === undefined) {
        changes.publish();
      }

      return answer;
    } catch (error) {
      if (error instanceof RollbackError) {
        return error.refusal;
      }

      throw error;
    }
  };

  return { read, write, transact, follow: changes.subscribe };
}

function createTransaction(
  db: ImpTransaction,
  atMs: number,
  markMutation: () => void,
  markEvent: () => void,
): Transaction {
  const proofs = new WeakMap<WritableImp, { readonly id: ImpID; readonly generation: number }>();
  const generations = new Map<ImpID, number>();

  const generation = (id: ImpID) => generations.get(id) ?? 0;

  const sending = new Map<ImpID, string>();

  const revoke = (id: ImpID) => {
    generations.set(id, generation(id) + 1);
    sending.delete(id);
  };

  return {
    db,
    markMutation,
    markEvent,
    checkTickets: async () => {
      for (const [id, prior] of sending) {
        const current = await readSendingTicket(db, id);

        if (current !== prior) {
          revoke(id);
        }
      }
    },
    atMs,
    issue: (imp, ticket) => {
      if (imp.claim?.ownerMay === 'keep' && !imp.claim.isHidden && ticket !== null) {
        sending.set(imp.id, ticket);
      }

      const proof: WritableImp = { ...imp, [WRITABLE]: true };

      if (imp.claim?.ownerMay !== 'remove') {
        proofs.set(proof, { id: imp.id, generation: generation(imp.id) });
      }

      return proof;
    },
    requireProof: (proof) => {
      const record = proofs.get(proof);

      invariant(
        record && record.id === proof.id && record.generation === generation(record.id),
        'Expected a live write proof for this imp and transaction.',
      );

      return record.id;
    },
    revoke,
  };
}
