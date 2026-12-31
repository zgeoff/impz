import type { SessionInfo } from '@impz/agent-protocol';
import { ImpdError } from '../../platform/errors/impd-error';
import type { ExecStream } from '../../vm/agent-client/exec-stream';
import { buildBrokerNotReadyError } from './build-broker-env';
import type { PreparedSessions } from './types';

interface CheckBrokerAttachOptions {
  readonly impId: string;
  readonly name: string;
  readonly resumeGeneration: string | undefined;
  readonly sessions: readonly SessionInfo[];
}

export async function checkBrokerAttach(
  prepared: PreparedSessions,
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

    const refused = await checkCoverage(prepared, impId, generation, name);

    if (refused !== null) {
      return refused;
    }
  }

  return null;
}

export async function readPreparedGeneration(
  prepared: PreparedSessions,
  options: Omit<CheckBrokerAttachOptions, 'resumeGeneration'>,
): Promise<string | null> {
  const session = options.sessions.find((item) => item.name === options.name);

  if (session === undefined) {
    return null;
  }

  const generation = session.executionGeneration || undefined;

  const refusal = await checkCoverage(prepared, options.impId, generation, options.name);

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
  prepared: PreparedSessions,
  options: CheckOpenedSessionOptions,
): Promise<Error | null> {
  options.signal?.throwIfAborted();
  const impId = options.impId;
  const output = options.stream.output;
  const generation = output?.continuity === 'offsets' ? output.executionGeneration : undefined;

  if (!options.stream.created) {
    return checkCoverage(prepared, impId, generation, options.name);
  }

  if (generation !== undefined) {
    // The agent keeps an exited run listed while a resume can still attach to it.
    const listed = options.sessions.flatMap((session) =>
      session.executionGeneration === '' ? [] : [session.executionGeneration],
    );

    const refused = await prepared.write(impId, { generation, listed, signal: options.signal });

    if (refused !== null) {
      return new ImpdError(refused.code, { message: refused.message, data: refused.data });
    }
  }

  return null;
}

async function checkCoverage(
  prepared: PreparedSessions,
  impId: string,
  generation: string | undefined,
  name: string,
): Promise<Error | null> {
  const isRecorded = generation === undefined ? false : await prepared.probe(impId, generation);

  return isRecorded
    ? null
    : buildBrokerNotReadyError(`session ${name} was started without the broker requirement`);
}
