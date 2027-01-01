import type { ColdBoot } from '@impz/api';
import { isRecord } from '@zgeoff/std';
import { AgentError } from '../../vm/agent-client/agent-connection';
import type { ConnectedExecStream } from '../../vm/agent-client/exec-stream';
import { isAgentError } from '../../vm/agent-client/is-agent-error';

// The agent knows the boots of its own guest alone, so impd adds the cold boots it has on record.
export async function withColdBoots<Opened extends ConnectedExecStream | null>(
  opening: Promise<Opened>,
  readBoots: () => Promise<readonly ColdBoot[]>,
): Promise<Opened | ConnectedExecStream> {
  let stream: Opened;

  try {
    stream = await opening;
  } catch (error) {
    if (isAgentError(error, 'NO_SESSION') && isRecord(error.data)) {
      const coldBoots = await readBoots();

      throw new AgentError(error.code, error.detail, { ...error.data, coldBoots });
    }

    throw error;
  }

  if (stream === null || stream.output?.continuity !== 'offsets') {
    return stream;
  }

  const opened: ConnectedExecStream = stream;
  const output = stream.output;

  const coldBoots = await readBoots().catch((error: unknown) => {
    opened.close();
    throw error;
  });

  return { ...opened, output: { ...output, coldBoots } };
}
