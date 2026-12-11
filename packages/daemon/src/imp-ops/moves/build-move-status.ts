import type { MoveStatus } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import type { SendTicketRecord } from '../../platform/db/read-send-ticket';

interface StatusSources {
  readonly imp: Readonly<Pick<ImpRecord, 'moveState'>>;

  // the sender's newest ticket of the imp
  readonly ticket: Readonly<SendTicketRecord> | undefined;

  // the receiver's ticket of the imp that this host stages
  readonly received: Readonly<Pick<MoveTicketRow, 'id' | 'peer_issuer'>> | undefined;
}

// The status of a move as the imp's mark, the sender's ticket and the receiver's ticket give it
export function buildMoveStatus(sources: Readonly<StatusSources>): MoveStatus {
  // A new move marks the imp before it records its ticket, and the newest ticket on record is then
  // the one of an earlier move that aborted, which this move does not own.
  const isEarlierMove =
    sources.imp.moveState === 'sending' && sources.ticket?.outcome === 'aborted';

  return {
    ...(sources.ticket !== undefined &&
      !isEarlierMove && {
        set: {
          ticketId: sources.ticket.id,
          phase: sources.ticket.phase,
          outcome: sources.ticket.outcome,
          peer: sources.ticket.peer_issuer,
        },
      }),
    ...(sources.received !== undefined &&
      sources.imp.moveState === 'receiving' && {
        receive: { ticketId: sources.received.id, peer: sources.received.peer_issuer },
      }),
    state: sources.imp.moveState,
  };
}
