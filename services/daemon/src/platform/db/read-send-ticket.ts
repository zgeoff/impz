import { sql } from 'kysely';
import type { Selectable } from 'kysely';
import type { DB } from './db';
import type { ImpQueries } from './open-database';
import type { SendOutcome } from './types';

// A sender's ticket with the outcome on record for it, or null while it has none
export type SendTicketRecord = Selectable<DB['move_send_tickets']> & {
  readonly outcome: SendOutcome | null;
};

export function readSendTicket(
  db: ImpQueries,
  ticketId: string,
): Promise<SendTicketRecord | undefined> {
  return selectTickets(db).where('move_send_tickets.id', '=', ticketId).executeTakeFirst();
}

// The tickets of an imp that nothing has ended: no `aborted` outcome, and not done. At most one
// exists, because a ticket is recorded only for an imp that has none.
export function readOpenSendTicket(
  db: ImpQueries,
  impId: string,
): Promise<SendTicketRecord | undefined> {
  return selectTickets(db)
    .where('move_send_tickets.imp_id', '=', impId)
    .where('move_send_tickets.done_at', 'is', null)
    .where((builder) =>
      builder.or([
        builder('move_send_outcomes.outcome', 'is', null),
        builder('move_send_outcomes.outcome', '!=', 'aborted'),
      ]),
    )
    .executeTakeFirst();
}

// The ticket of an imp that its status shows: one with no outcome first, then the newest issued,
// then the last recorded, so a live move shows over an aborted one that was issued at the same time
export function readLatestSendTicket(
  db: ImpQueries,
  impId: string,
): Promise<SendTicketRecord | undefined> {
  return selectTickets(db)
    .where('move_send_tickets.imp_id', '=', impId)
    .orderBy(sql`move_send_outcomes.outcome IS NULL`, 'desc')
    .orderBy('move_send_tickets.issued_at', 'desc')
    .orderBy(sql`move_send_tickets.rowid`, 'desc')
    .limit(1)
    .executeTakeFirst();
}

// the tickets past their expiry that have no outcome yet
export function listExpiredSendTickets(db: ImpQueries, nowMs: number): Promise<SendTicketRecord[]> {
  return selectTickets(db)
    .where('move_send_tickets.expires_at', '<=', nowMs)
    .where('move_send_outcomes.outcome', 'is', null)
    .execute();
}

// The tickets with no outcome that the receiver never read, issued before the given time. The
// receiver's first-read deadline is shorter than the wait that this time stands for, so no such
// ticket can still be read.
export function listUnreadSendTickets(
  db: ImpQueries,
  issuedBeforeMs: number,
): Promise<SendTicketRecord[]> {
  return selectTickets(db)
    .where('move_send_tickets.issued_at', '<', issuedBeforeMs)
    .where('move_send_outcomes.outcome', 'is', null)
    .where((builder) =>
      builder.not(
        builder.exists(
          builder
            .selectFrom('move_send_reads')
            .select('move_send_reads.digest')
            .whereRef('move_send_reads.ticket_id', '=', 'move_send_tickets.id'),
        ),
      ),
    )
    .execute();
}

// the tickets whose `done` marked a removal that has not ended
export function listUnfinishedSendDones(db: ImpQueries): Promise<SendTicketRecord[]> {
  return selectTickets(db)
    .where('move_send_tickets.done_requested_at', 'is not', null)
    .where('move_send_tickets.done_at', 'is', null)
    .execute();
}

export function listEndedSendTickets(db: ImpQueries): Promise<SendTicketRecord[]> {
  return selectTickets(db)
    .where((builder) =>
      builder.or([
        builder('move_send_outcomes.outcome', '=', 'aborted'),
        builder('move_send_tickets.done_at', 'is not', null),
      ]),
    )
    .execute();
}

function selectTickets(db: ImpQueries) {
  return db
    .selectFrom('move_send_tickets')
    .leftJoin('move_send_outcomes', 'move_send_outcomes.ticket_id', 'move_send_tickets.id')
    .selectAll('move_send_tickets')
    .select('move_send_outcomes.outcome');
}
