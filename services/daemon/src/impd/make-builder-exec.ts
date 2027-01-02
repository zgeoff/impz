import { RefusalError } from '../core/errors/refusal-error';
import { isRefused } from '../core/tables/refused';
import type { OpenImpGuest } from '../core/uses/create-guest-opener';
import { openCountedStream } from '../core/uses/open-counted-stream';
import type { ClaimToken } from '../core/write-imp/claim';
import type { StartTimer } from '../platform/process/start-timer';
import type { BuilderExecBackend } from '../services/images/types';
import { openExecStream } from '../vm/agent-client/exec-stream';
import type { AgentExecRequest, ExecStream } from '../vm/agent-client/exec-stream';
import { withConnectFailure } from '../vm/agent-client/with-connect-failure';

interface BuilderExecDeps {
  readonly openGuest: OpenImpGuest;

  // times how long an exec may take to start
  readonly startTimer: StartTimer;
}

// a builder is ready about 2.5 s after its boot on a CI host, so 30 s leaves room for a slow first
// start; an exec with no start is never resent, since it could run twice
const BUILDER_EXEC_START_TIMEOUT_MS = 30_000;

export function makeBuilderExec(deps: BuilderExecDeps) {
  return async (
    builder: Parameters<BuilderExecBackend['openBuilderExec']>[0],
    request: AgentExecRequest,
    token: ClaimToken,
  ): Promise<ExecStream> => {
    const guest = await deps.openGuest(
      { id: builder.id, by: 'impd', reference: builder.name },
      { countAs: 'exec', mode: 'wake', token },
    );

    // a build's exec has no answer but its stream
    if (isRefused(guest)) {
      throw new RefusalError(guest);
    }

    return openCountedStream(guest, () =>
      withConnectFailure({ imp: guest.imp.name, op: request.argv[0] ?? 'exec' }, () =>
        openExecStream(guest.dial, request, {
          startTimeoutMs: BUILDER_EXEC_START_TIMEOUT_MS,
          startTimer: deps.startTimer,
        }),
      ),
    );
  };
}
