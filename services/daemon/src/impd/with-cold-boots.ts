import { isRecord } from '@zgeoff/std';
import { listColdBoots } from '../platform/db/list-cold-boots';
import type { ImpDatabase } from '../platform/db/open-database';
import { AgentError } from '../vm/agent-client/agent-connection';
import type { ConnectedExecStream } from '../vm/agent-client/exec-stream';
import { isAgentError } from '../vm/agent-client/is-agent-error';

export async function withColdBoots(
  db: ImpDatabase,
  impID: string,
  opening: Promise<ConnectedExecStream>,
): Promise<ConnectedExecStream> {
  let stream: ConnectedExecStream;

  try {
    stream = await opening;
  } catch (error) {
    if (isAgentError(error, 'NO_SESSION') && isRecord(error.data)) {
      const coldBoots = await listColdBoots(db, impID);

      throw new AgentError(error.code, error.detail, { ...error.data, coldBoots });
    }

    throw error;
  }

  const output = stream.output;

  if (output?.continuity !== 'offsets') {
    return stream;
  }

  const coldBoots = await listColdBoots(db, impID).catch((error: unknown) => {
    stream.close();
    throw error;
  });

  return { ...stream, output: { ...output, coldBoots } };
}
