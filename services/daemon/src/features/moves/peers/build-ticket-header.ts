export const MOVE_TICKET_HEADER = 'imp-move-ticket';

export function buildTicketHeader(ticket: string): Record<string, string> {
  return { [MOVE_TICKET_HEADER]: ticket };
}
