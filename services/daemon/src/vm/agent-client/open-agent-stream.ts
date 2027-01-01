import { match } from 'ts-pattern';
import { openAttachStream, openExecStream } from './exec-stream';
import type { AgentExecRequest, ConnectedExecStream } from './exec-stream';
import type { AgentStreamStart, StreamGuest } from './types';
import { withConnectFailure } from './with-connect-failure';

export function openAgentStream(
  guest: StreamGuest,
  start: AgentStreamStart,
  signal: AbortSignal | undefined,
): Promise<ConnectedExecStream> {
  return match(start)
    .with({ kind: 'exec' }, (exec) => openExec(guest, exec.request, signal))
    .with({ kind: 'attach' }, (attach) =>
      openAttachStream(guest.dial, attach.request, undefined, signal),
    )
    .exhaustive();
}

function openExec(
  guest: StreamGuest,
  request: AgentExecRequest,
  signal: AbortSignal | undefined,
): Promise<ConnectedExecStream> {
  const op = request.outer === true ? 'exec.outer' : 'exec';

  return withConnectFailure({ imp: guest.name, op }, () =>
    openExecStream(guest.dial, request, { signal }),
  );
}
