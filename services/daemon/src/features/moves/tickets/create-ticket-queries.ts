import type { ImpID, Trx } from '../../../core/tables/types';
import { TOLD_MS } from './constants';
import { isTicketOpen } from './is-ticket-open';
import { readReceiveTicket } from './read-receive-ticket';
import { readSendTicket } from './read-send-ticket';
import type { MoveTicket, ReceiveTicket, SendTicket, TicketDeps } from './types';

export interface TicketQueries {
  readonly readTicket: (id: string, trx?: Trx) => Promise<MoveTicket | null>;

  // The newest ticket about an imp, on either side. It leaves out a hand-over of long ago: the imp
  // may have come back since, by a ticket that the host has forgotten.
  readonly readLastTicket: (impID: ImpID) => Promise<MoveTicket | null>;

  // oldest first, of every imp or of the imps given
  readonly listOpenTickets: (impIDs?: readonly ImpID[]) => Promise<readonly MoveTicket[]>;

  // the moves that only the other host can take on, since before a time
  readonly countWaiting: (beforeMs: number) => Promise<number>;
}

export function createTicketQueries(deps: Pick<TicketDeps, 'tables' | 'nowMs'>): TicketQueries {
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

      const toldSinceMs = deps.nowMs() - TOLD_MS;
      const told = sent.filter((row) => row.phase !== 'removed' || row.changedAtMs >= toldSinceMs);

      return sortTickets(told, received).at(-1) ?? null;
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
