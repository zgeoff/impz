import type { MoveStatus } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import type { SendTicketRecord } from '../../platform/db/read-send-ticket';

interface StatusSources {
  readonly imp: Readonly<Pick<ImpRecord, 'id' | 'name' | 'project' | 'moveState' | 'moveTicketId'>>;

  // the sender's newest ticket of the imp
  readonly ticket: Readonly<SendTicketRecord> | undefined;

  // the receiver's ticket of the imp that this host stages
  readonly received:
    | Readonly<
        Pick<
          MoveTicketRow,
          | 'id'
          | 'peer_issuer'
          | 'imp_id'
          | 'name'
          | 'project'
          | 'stream_used_at'
          | 'committed_at'
          | 'kind'
        >
      >
    | undefined;
}

// The status of a move as the imp's mark, the sender's ticket and the receiver's ticket give it
export function buildMoveStatus(sources: Readonly<StatusSources>): MoveStatus {
  // The newest ticket belongs to an earlier move when a new move has marked the imp before its own
  // ticket, or when the imp carries no `moved` mark beside a `moved` ticket: it came back.
  const isEarlierMove =
    (sources.imp.moveState === 'sending' && sources.ticket?.outcome === 'aborted') ||
    (sources.imp.moveState !== 'moved' && sources.ticket?.outcome === 'moved');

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
      sources.imp.moveState === 'receiving' &&
      sources.received.kind === 'set' &&
      sources.received.stream_used_at !== null &&
      sources.received.committed_at === null &&
      sources.received.id === sources.imp.moveTicketId &&
      sources.received.imp_id === sources.imp.id &&
      sources.received.name === sources.imp.name &&
      sources.received.project === sources.imp.project && {
        receive: { ticketId: sources.received.id, peer: sources.received.peer_issuer },
      }),
    state: sources.imp.moveState,
  };
}
