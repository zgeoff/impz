import { match } from 'ts-pattern';
import type { MoveTicket } from './types';

// Whether the move still goes on for a client. An imp that arrived is in use, so its ticket has
// ended here even while the source hasn't heard of it.
export function isTicketOpen(ticket: MoveTicket): boolean {
  return match(ticket.row.phase)
    .with('preparing', 'offered', 'moved', 'removing', 'fetching', 'asking', 'dropping', () => true)
    .with('removed', 'aborted', 'here', 'done', 'dropped', () => false)
    .exhaustive();
}
