import type { SessionLog } from '@impz/api';
import { requireFeatures } from '@impz/client';
import type { CommandIO } from '../cli/command-io';
import { RefusedError } from '../cli/refused-error';
import type { ImpClient } from '../config/create-imp-client';

type SessionLogClient = Pick<ImpClient, 'sessions' | 'system'>;

interface SessionLogSelection {
  readonly name: string;
  readonly session: string;

  // the newest one when left out
  readonly generation: string | undefined;
  readonly from: number;
}

export async function writeSessionLog(
  client: SessionLogClient,
  io: CommandIO,
  selection: SessionLogSelection,
): Promise<void> {
  const name = selection.name;
  const session = selection.session;
  const named = selection.generation;
  let offset = selection.from;

  await requireFeatures(client, { sessionLog: 'read no log' });

  const executionGeneration = await readGeneration(client, name, session, named);

  if (named === undefined) {
    io.printError(`impz: generation ${executionGeneration}`);
  }

  for (;;) {
    const read = await client.sessions.readLog({
      name,
      session,
      executionGeneration,
      from: offset,
    });

    if (read.gap !== undefined) {
      io.printError(
        `impz: bytes ${String(read.gap.from)} to ${String(read.gap.to)} are not in the log`,
      );
    }

    const buffer = await read.data.arrayBuffer();

    const data = new Uint8Array(buffer);

    if (data.byteLength === 0) {
      return;
    }

    io.writeOut(data);

    offset = read.offset + data.byteLength;
  }
}

async function readGeneration(
  client: SessionLogClient,
  name: string,
  session: string,
  generation: string | undefined,
): Promise<string> {
  if (generation !== undefined) {
    return generation;
  }

  const logs: readonly SessionLog[] = await client.sessions.logs({ name, session });

  const [newest] = logs;

  if (newest === undefined) {
    throw new RefusedError('NOT_FOUND', `imp ${name} has no log of session ${session}`);
  }

  return newest.executionGeneration;
}
