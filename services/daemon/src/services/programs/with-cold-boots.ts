import type { ColdBoot } from '@impz/api';
import { isRecord } from '@zgeoff/std';
import { listColdBoots } from '../../platform/db/list-cold-boots';
import type { ImpDatabase } from '../../platform/db/open-database';
import { AgentError } from '../../vm/agent-client/agent-connection';
import type { ConnectedExecStream } from '../../vm/agent-client/exec-stream';
import { isAgentError } from '../../vm/agent-client/is-agent-error';

export async function withColdBoots(
  db: ImpDatabase,
  impID: string,
  opening: Promise<ConnectedExecStream>,
  known?: readonly ColdBoot[],
): Promise<ConnectedExecStream> {
  const readBoots = () => (known === undefined ? listColdBoots(db, impID) : Promise.resolve(known));
  let stream: ConnectedExecStream;

  try {
    stream = await opening;
  } catch (error) {
    if (isAgentError(error, 'NO_SESSION') && isRecord(error.data)) {
      const coldBoots = await readBoots();

      throw new AgentError(error.code, error.detail, { ...error.data, coldBoots });
    }

    throw error;
  }

  const output = stream.output;

  if (output?.continuity !== 'offsets') {
    return stream;
  }

  const coldBoots = await readBoots().catch((error: unknown) => {
    stream.close();
    throw error;
  });

  return { ...stream, output: { ...output, coldBoots } };
}
