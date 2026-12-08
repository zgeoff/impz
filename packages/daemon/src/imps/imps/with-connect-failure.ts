import { getErrorMessage } from '@impz/shared';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { AgentConnectTimeoutError } from '../../vm/agent-client/agent-connect-timeout-error';
import { AgentDialError } from '../../vm/imps-contract/agent-dial-error';

// An exec that never reached its agent says which imp and which op, and how far the dial got, as
// the 502 that impd gives any other failure to reach what it calls.
export async function withConnectFailure<T>(
  target: Readonly<{ imp: string; op: string }>,
  open: () => Promise<T>,
): Promise<T> {
  try {
    return await open();
  } catch (error) {
    if (!(error instanceof AgentConnectTimeoutError) && !(error instanceof AgentDialError)) {
      throw error;
    }

    const stage = error.stage ?? 'unknown';
    const elapsedMs = error.elapsedMs ?? -1;

    getImpdLogger('imps')
      .with({ imp: target.imp })
      .warning('the agent connection for {op} failed at the {stage} stage after {elapsedMs} ms', {
        op: target.op,
        stage,
        elapsedMs,
      });

    throw new ImpdError('BAD_GATEWAY', {
      message: `${target.imp}: the agent connection for ${target.op} failed: ${getErrorMessage(error)}`,
      cause: error,
    });
  }
}
