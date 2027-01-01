import type { SessionInfo } from '@impz/agent-protocol';
import type { Refused } from '../../core/tables/refused';
import type { ExecStream } from '../../vm/agent-client/exec-stream';
import { checkRecordedSession } from './check-recorded-session';
import type { SessionCheckDeps } from './types';

interface CheckOpenedSessionOptions {
  readonly impId: string;
  readonly name: string;
  readonly stream: Pick<ExecStream, 'created' | 'output'>;
  readonly sessions: readonly SessionInfo[];
  readonly signal: AbortSignal;
}

// records a session that the start made, and checks one that it joined
export async function checkOpenedSession(
  deps: SessionCheckDeps,
  options: CheckOpenedSessionOptions,
): Promise<Refused | null> {
  options.signal.throwIfAborted();

  const impId = options.impId;
  const output = options.stream.output;
  const generation = output?.continuity === 'offsets' ? output.executionGeneration : undefined;

  if (!options.stream.created) {
    const joined = await checkRecordedSession(deps, impId, generation, options.name);

    return joined;
  }

  if (generation === undefined) {
    return null;
  }

  // The agent keeps an exited run listed while a resume can still attach to it.
  const listed = options.sessions.flatMap((session) =>
    session.executionGeneration === '' ? [] : [session.executionGeneration],
  );

  return deps.preparedSessions.write(impId, { generation, listed, signal: options.signal });
}
