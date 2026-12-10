import type { MoveStatus } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import type { SendTicketRecord } from '../../platform/db/read-send-ticket';

interface StatusSources {
  readonly imp: Readonly<Pick<ImpRecord, 'moveState'>>;

  // the send that runs in this process, copied when the status was read
  readonly task:
    | Readonly<{
        sentBytes: number;
        totalBytes: number;
        isDone: boolean;
        error: string | null;
      }>
    | undefined;
  readonly row:
    | Readonly<{
        peer_url: string | null;
        total_bytes: number;
        error: string | null;
      }>
    | undefined;
  readonly last: Readonly<{ isDone: boolean; error: string | null }> | undefined;

  // the sender's ticket of a move over a set, which has no `task` or `row`
  readonly ticket: Readonly<SendTicketRecord> | undefined;

  // the receiver's ticket of the imp that this host stages
  readonly received: Readonly<Pick<MoveTicketRow, 'id' | 'kind' | 'peer_issuer'>> | undefined;
}

// The status of a move as the running send, the stored row, the last finished send and the
// sender's ticket give it, in that order of precedence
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
      sources.received.kind === 'set' &&
      sources.imp.moveState === 'receiving' && {
        receive: { ticketId: sources.received.id, peer: sources.received.peer_issuer },
      }),
    state: sources.imp.moveState,
    peer: sources.row?.peer_url ?? null,
    sentBytes: sources.task?.sentBytes ?? 0,
    totalBytes: sources.task?.totalBytes ?? sources.row?.total_bytes ?? 0,
    isDone: sources.task?.isDone ?? sources.last?.isDone ?? false,
    error: sources.task?.error ?? sources.row?.error ?? sources.last?.error ?? null,
  };
}
