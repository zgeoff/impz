import type { ColdBoot } from '@impz/api';
import { match } from 'ts-pattern';
import { openAttachStream, openExecStream } from './exec-stream';
import type { AgentExecRequest, ConnectedExecStream } from './exec-stream';
import type { AgentStreamStart, StreamGuest } from './types';
import { withColdBoots } from './with-cold-boots';
import { withConnectFailure } from './with-connect-failure';

export interface StreamOptions {
  readonly signal: AbortSignal | undefined;
  readonly readColdBoots: (impID: string) => Promise<readonly ColdBoot[]>;
}

export function openAgentStream(
  guest: StreamGuest,
  start: AgentStreamStart,
  options: StreamOptions,
): Promise<ConnectedExecStream> {
  const readBoots = () => options.readColdBoots(guest.id);

  return match(start)
    .with({ kind: 'exec' }, (exec) => {
      const opening = openExec(guest, exec.request, options.signal);
      const isSession = exec.request.session !== undefined && exec.request.outer !== true;

      return isSession ? withColdBoots(opening, readBoots) : opening;
    })
    .with({ kind: 'attach' }, (attach) =>
      withColdBoots(
        openAttachStream(guest.dial, attach.request, undefined, options.signal),
        readBoots,
      ),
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
