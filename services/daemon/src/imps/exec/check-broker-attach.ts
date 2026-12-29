import type { SessionInfo } from '@impz/agent-protocol';
import type { ImpDatabase } from '../../platform/db/open-database';
import { probeBrokerSession, writeBrokerSession } from '../../platform/db/write-broker-session';
import type { ExecStream } from '../../vm/agent-client/exec-stream';
import { buildBrokerNotReadyError } from './check-broker-ready';

interface CheckBrokerAttachOptions {
  readonly impId: string;
  readonly name: string;
  readonly resumeGeneration: string | undefined;
  readonly sessions: readonly SessionInfo[];
}

export async function checkBrokerAttach(
  db: ImpDatabase,
  options: CheckBrokerAttachOptions,
): Promise<Error | null> {
  const impId = options.impId;
  const name = options.name;
  const resumeGeneration = options.resumeGeneration;

  const attached = options.sessions.filter(
    (session) =>
      session.name === name &&
      (session.state === 'running' ||
        (resumeGeneration !== undefined && session.executionGeneration === resumeGeneration)),
  );

  for (const session of attached) {
    const generation = session.executionGeneration === '' ? undefined : session.executionGeneration;

    const refused = await checkCoverage(db, impId, generation, name);

    if (refused !== null) {
      return refused;
    }
  }

  return null;
}

export async function readPreparedGeneration(
  db: ImpDatabase,
  options: Omit<CheckBrokerAttachOptions, 'resumeGeneration'>,
): Promise<string | null> {
  const session = options.sessions.find((item) => item.name === options.name);

  if (session === undefined) {
    return null;
  }

  const generation = session.executionGeneration || undefined;

  const refusal = await checkCoverage(db, options.impId, generation, options.name);

  if (refusal !== null) {
    throw refusal;
  }

  return session.executionGeneration;
}

interface CheckOpenedSessionOptions {
  readonly impId: string;
  readonly name: string;
  readonly stream: Pick<ExecStream, 'created' | 'output'>;
  readonly sessions: readonly SessionInfo[];
  readonly signal: AbortSignal | undefined;
}

export async function checkOpenedSession(
  db: ImpDatabase,
  options: CheckOpenedSessionOptions,
): Promise<Error | null> {
  options.signal?.throwIfAborted();
  const impId = options.impId;
  const output = options.stream.output;
  const generation = output?.continuity === 'offsets' ? output.executionGeneration : undefined;

  if (!options.stream.created) {
    return checkCoverage(db, impId, generation, options.name);
  }

  if (generation !== undefined) {
    // The agent keeps an exited run listed while a resume can still attach to it.
    const listed = options.sessions.flatMap((session) =>
      session.executionGeneration === '' ? [] : [session.executionGeneration],
    );

    await writeBrokerSession(db, impId, { generation, listed, signal: options.signal });
  }

  return null;
}

async function checkCoverage(
  db: ImpDatabase,
  impId: string,
  generation: string | undefined,
  name: string,
): Promise<Error | null> {
  const isRecorded =
    generation === undefined ? false : await probeBrokerSession(db, impId, generation);

  return isRecorded
    ? null
    : buildBrokerNotReadyError(`session ${name} was started without the broker requirement`);
}
