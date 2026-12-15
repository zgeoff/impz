import invariant from 'tiny-invariant';
import type { ImpQueries } from './open-database';

// Each delete names its tickets in an `in (...)` list, and SQLite refuses a statement with too many
// variables, so a backlog goes in batches of this size.
const REMOVE_BATCH_SIZE = 500;

// Removes, with their reads and outcome, the sender's tickets expired before the cutoff, which each
// batch reads once inside its transaction, that are `aborted` or `moved` with `done` finished. A
// `moved` ticket whose `done` has not finished stays, since the sender keeps its files until then.
export async function removeFinishedSendTickets(
  db: ImpQueries,
  readCutoffMs: () => number,
  batchSize: number = REMOVE_BATCH_SIZE,
): Promise<number> {
  invariant(
    Number.isInteger(batchSize) && batchSize > 0,
    'a prune batch holds a whole number of tickets',
  );

  let removed = 0;

  for (;;) {
    const count = await removeBatch(db, readCutoffMs, batchSize);

    removed += count;

    if (count < batchSize) {
      return removed;
    }
  }
}

function removeBatch(
  db: ImpQueries,
  readCutoffMs: () => number,
  batchSize: number,
): Promise<number> {
  return db.transaction().execute(async (trx) => {
    const expiredBeforeMs = readCutoffMs();

    const finished = await trx
      .selectFrom('move_send_tickets')
      .innerJoin('move_send_outcomes', 'move_send_outcomes.ticket_id', 'move_send_tickets.id')
      .select('move_send_tickets.id')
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

    const ids = finished.map((row) => row.id);

    if (ids.length === 0) {
      return 0;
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

    return ids.length;
  });
}
