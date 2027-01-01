import type { ImpClient } from '../config/create-imp-client';

type MoveTicket = Awaited<ReturnType<ImpClient['moves']['status']>>;

// where a move of the imp stands on this host
export interface ExplainedMove {
  readonly kind: 'sending' | 'receiving';
  readonly ticketId: string;
  readonly phase: string;

  // the other host, by the name this host trusts it under, or its issuer
  readonly peer: string;

  // left out while nobody gave the move up
  readonly why?: string;
}

export function buildExplainedMove(ticket: Readonly<MoveTicket>): ExplainedMove {
  return {
    kind: ticket.side === 'source' ? 'sending' : 'receiving',
    ticketId: ticket.ticket,
    phase: ticket.phase,
    peer: ticket.peer,
    ...(ticket.why !== null && { why: ticket.why.message }),
  };
}
