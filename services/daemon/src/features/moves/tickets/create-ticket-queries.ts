import type { ImpID, Trx } from '../../../core/tables/types';
import { isTicketOpen } from './is-ticket-open';
import { readReceiveTicket } from './read-receive-ticket';
import { readSendTicket } from './read-send-ticket';
import type { MoveTicket, ReceiveTicket, SendTicket, TicketDeps } from './types';

export interface TicketQueries {
  readonly readTicket: (id: string, trx?: Trx) => Promise<MoveTicket | null>;

  // the newest ticket about an imp, on either side
  readonly readLastTicket: (impID: ImpID) => Promise<MoveTicket | null>;

  // oldest first, of every imp or of the imps given
  readonly listOpenTickets: (impIDs?: readonly ImpID[]) => Promise<readonly MoveTicket[]>;

  // the moves that only the other host can take on, since before a time
  readonly countWaiting: (beforeMs: number) => Promise<number>;
}

export function createTicketQueries(deps: Pick<TicketDeps, 'tables'>): TicketQueries {
  const selectSent = () => deps.tables.select().from('send_tickets');
  const selectReceived = () => deps.tables.select().from('receive_tickets');

  return {
    readTicket: async (id, trx) => {
      const sent = await readSendTicket(deps.tables, id, trx);

      if (sent !== null) {
        return toSource(sent);
      }

      const received = await readReceiveTicket(deps.tables, id, trx);

      return received === null ? null : toTarget(received);
    },
    readLastTicket: async (impID) => {
      const sent = await selectSent().where('impID', '=', impID).list();
      const received = await selectReceived().where('impID', '=', impID).list();

      return sortTickets(sent, received).at(-1) ?? null;
    },
    listOpenTickets: async (impIDs) => {
      const sent = await (impIDs === undefined
        ? selectSent().list()
        : selectSent().whereIn('impID', impIDs).list());

      const received = await (impIDs === undefined
        ? selectReceived().list()
        : selectReceived().whereIn('impID', impIDs).list());

      return sortTickets(sent, received).filter((ticket) => isTicketOpen(ticket));
    },
    countWaiting: async (beforeMs) => {
      const sent = await selectSent()
        .where('phase', '=', 'moved')
        .where('changedAtMs', '<', beforeMs)
        .list();

      const received = await selectReceived()
        .where('phase', '=', 'asking')
        .where('changedAtMs', '<', beforeMs)
        .list();

      return sent.length + received.length;
    },
  };
}

function toSource(row: SendTicket): MoveTicket {
  return { side: 'source', row };
}

function toTarget(row: ReceiveTicket): MoveTicket {
  return { side: 'target', row };
}

function sortTickets(
  sent: readonly SendTicket[],
  received: readonly ReceiveTicket[],
): readonly MoveTicket[] {
  return [...sent.map((row) => toSource(row)), ...received.map((row) => toTarget(row))].toSorted(
    (left, right) => left.row.createdAtMs - right.row.createdAtMs,
  );
}
