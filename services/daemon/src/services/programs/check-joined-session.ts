import type { SessionInfo } from '@impz/agent-protocol';
import type { Refused } from '../../core/tables/refused';
import { checkRecordedSession } from './check-recorded-session';
import type { SessionCheckDeps } from './types';

interface CheckJoinedSessionOptions {
  readonly impId: string;
  readonly name: string;
  readonly resumeGeneration: string | undefined;
  readonly sessions: readonly SessionInfo[];
}

// checks the session that a start would join instead of making one
export async function checkJoinedSession(
  deps: SessionCheckDeps,
  options: CheckJoinedSessionOptions,
): Promise<Refused | null> {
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

    const refused = await checkRecordedSession(deps, impId, generation, name);

    if (refused !== null) {
      return refused;
    }
  }

  return null;
}
