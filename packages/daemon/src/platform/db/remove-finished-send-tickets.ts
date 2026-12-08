import type { ImpQueries } from './open-database';

// Each delete names its tickets in an `in (...)` list, and SQLite refuses a statement with too many
// variables, so a backlog goes in batches of this size.
const REMOVE_BATCH_SIZE = 500;

// Removes, with their reads and outcome, the sender's tickets that expired before `expiredBeforeMs`
// and that nothing will ask about again: `aborted`, or `moved` with its `done` finished. A `moved`
// ticket whose `done` has not finished stays, since the sender keeps its files until it does.
export async function removeFinishedSendTickets(
  db: ImpQueries,
  expiredBeforeMs: number,
): Promise<number> {
  let removed = 0;

  for (;;) {
    const count = await removeBatch(db, expiredBeforeMs);

    removed += count;

    if (count < REMOVE_BATCH_SIZE) {
      return removed;
    }
  }
}

function removeBatch(db: ImpQueries, expiredBeforeMs: number): Promise<number> {
  return db.transaction().execute(async (trx) => {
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
      .limit(REMOVE_BATCH_SIZE)
      .execute();

    const ids = finished.map((row) => row.id);

    if (ids.length === 0) {
      return 0;
    }

    await trx.deleteFrom('move_send_reads').where('ticket_id', 'in', ids).execute();
    await trx.deleteFrom('move_send_outcomes').where('ticket_id', 'in', ids).execute();
    await trx.deleteFrom('move_send_tickets').where('id', 'in', ids).execute();

    return ids.length;
  });
}
