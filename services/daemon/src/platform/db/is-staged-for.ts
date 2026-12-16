import type { ImpRecord } from './list-imps';

// Whether the imp is a move's staged copy for the ticket given. A staged imp that records no ticket,
// from before tickets were recorded on it, is staged for every ticket.
export function isStagedFor<T extends Pick<ImpRecord, 'moveState' | 'moveTicketId'>>(
  imp: T | undefined,
  ticketId: string | null,
): imp is T {
  return (
    imp?.moveState === 'receiving' && (imp.moveTicketId === ticketId || imp.moveTicketId === null)
  );
}
