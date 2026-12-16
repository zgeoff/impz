import type { StartTimer } from '../../platform/process/start-timer';
import { openExecStream } from '../../vm/agent-client/exec-stream';
import type { AgentExecRequest, ExecStream } from '../../vm/agent-client/exec-stream';
import type { AgentDial } from '../../vm/imps-contract/agent-dial';
import { withConnectFailure } from './with-connect-failure';

// a builder is ready about 2.5 s after its boot on a CI host, so 30 s leaves room for a slow first
// start; an exec with no start is never resent, since it could run twice
const BUILDER_EXEC_START_TIMEOUT_MS = 30_000;

// as long as the Firecracker dial waits for its OK, so neither gives up before the other
const BUILDER_EXEC_CONNECT_TIMEOUT_MS = 10_000;

export function openBuilderExecStream(
  dial: AgentDial,
  imp: string,
  request: Readonly<AgentExecRequest>,
  startTimer: StartTimer,
): Promise<ExecStream> {
  return withConnectFailure({ imp, op: request.argv[0] ?? 'exec' }, () =>
    openExecStream(dial, request, {
      startTimeoutMs: BUILDER_EXEC_START_TIMEOUT_MS,
      startTimer,
      connectTimeoutMs: BUILDER_EXEC_CONNECT_TIMEOUT_MS,
    }),
  );
}
