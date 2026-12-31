import type * as z from 'zod';
import type { MoveTicketSchema } from './move-ticket-schema';
import { ErrorSchema, LeftListSchema } from './tickets/constants';
import { isTicketOpen } from './tickets/is-ticket-open';
import type { MoveTicket } from './tickets/types';
import type { TrustedIssuer } from './trust/types';

// A ticket as a client reads it
export function showTicket(
  ticket: MoveTicket,
  hosts: readonly Pick<TrustedIssuer, 'issuer' | 'name'>[],
): z.output<typeof MoveTicketSchema> {
  const row = ticket.row;

  return {
    ticket: row.id,
    side: ticket.side,
    peer: hosts.find((host) => host.issuer === row.peer)?.name ?? row.peer,
    imp: { id: row.impID, name: row.impName, project: row.impProject },
    phase: row.phase,
    isOpen: isTicketOpen(ticket),
    why: row.why === null ? null : ErrorSchema.parse(JSON.parse(row.why)),
    left: LeftListSchema.parse(JSON.parse(row.leftBehind)),
    changedAtMs: row.changedAtMs,
  };
}
