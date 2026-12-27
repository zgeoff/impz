import invariant from 'tiny-invariant';
import type { ImpQueries } from './open-database';
import type { ImpTransaction } from './with-imp-transaction';

// Each delete names its tickets in an `in (...)` list, and SQLite refuses a statement with too many
// variables, so a backlog goes in batches of this size.
const REMOVE_BATCH_SIZE = 500;

type ReconcileAbortedHolds = (trx: ImpTransaction, ticketId: string) => Promise<boolean>;

// Removes, with their reads and outcome, the sender's tickets expired before the cutoff, which each
// batch reads once inside its transaction, that are `aborted` or `moved` with `done` finished. A
// `moved` ticket whose `done` has not finished stays, since the sender keeps its files until then.
export async function removeFinishedSendTickets(
  db: ImpQueries,
  readCutoffMs: () => number,
  reconcile: ReconcileAbortedHolds,
  batchSize: number = REMOVE_BATCH_SIZE,
): Promise<number> {
  invariant(
    Number.isInteger(batchSize) && batchSize > 0,
    'a prune batch holds a whole number of tickets',
  );

  let removed = 0;
  let after: string | undefined;

  for (;;) {
    const batch = await removeBatch(db, readCutoffMs, reconcile, { batchSize, after });

    removed += batch.count;
    after = batch.after;

    if (after === undefined) {
      return removed;
    }
  }
}

function removeBatch(
  db: ImpQueries,
  readCutoffMs: () => number,
  reconcile: ReconcileAbortedHolds,
  page: Readonly<{ batchSize: number; after: string | undefined }>,
): Promise<{ count: number; after: string | undefined }> {
  return db.transaction().execute(async (trx) => {
    const batchSize = page.batchSize;
    const after = page.after;
    const expiredBeforeMs = readCutoffMs();

    const finished = await trx
      .selectFrom('move_send_tickets')
      .innerJoin('move_send_outcomes', 'move_send_outcomes.ticket_id', 'move_send_tickets.id')
      .select(['move_send_tickets.id', 'move_send_outcomes.outcome'])
      .$if(after !== undefined, (query) => query.where('move_send_tickets.id', '>', after ?? ''))
      .orderBy('move_send_tickets.id')
      .where('move_send_tickets.expires_at', '<', expiredBeforeMs)
      .where((eb) =>
        eb.or([
          eb('move_send_outcomes.outcome', '=', 'aborted'),
          eb.and([
            eb('move_send_outcomes.outcome', '=', 'moved'),
            eb('move_send_tickets.done_at', 'is not', null),
          ]),
        ]),
      )
      .limit(batchSize)
      .execute();

    // Advance past unresolved holders, so one damaged set cannot stall other tickets.
    const next = finished.length === batchSize ? finished.at(-1)?.id : undefined;
    const ids: string[] = [];

    for (const row of finished) {
      if (row.outcome === 'aborted') {
        const cleared = await reconcile(trx, row.id);

        if (!cleared) {
          continue;
        }
      }

      ids.push(row.id);
    }

    if (ids.length === 0) {
      return { count: 0, after: next };
    }

    const reads = await trx
      .selectFrom('move_send_reads')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('ticket_id', 'in', ids)
      .executeTakeFirstOrThrow();

    const readsRemoved = await trx
      .deleteFrom('move_send_reads')
      .where('ticket_id', 'in', ids)
      .executeTakeFirst();

    invariant(readsRemoved.numDeletedRows === BigInt(reads.count), 'a prune left reads behind');

    const outcomesRemoved = await trx
      .deleteFrom('move_send_outcomes')
      .where('ticket_id', 'in', ids)
      .executeTakeFirst();

    invariant(
      outcomesRemoved.numDeletedRows === BigInt(ids.length),
      'a prune left outcomes behind',
    );

    const ticketsRemoved = await trx
      .deleteFrom('move_send_tickets')
      .where('id', 'in', ids)
      .executeTakeFirst();

    invariant(ticketsRemoved.numDeletedRows === BigInt(ids.length), 'a prune left tickets behind');

    return { count: ids.length, after: next };
  });
}
