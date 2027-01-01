import type { SessionInfo } from '@impz/agent-protocol';
import type { Refused } from '../../core/tables/refused';
import { checkRecordedSession } from './check-recorded-session';
import type { SessionCheckDeps } from './types';

interface ReadPreparedGenerationOptions {
  readonly impId: string;
  readonly name: string;
  readonly sessions: readonly SessionInfo[];
}

// null when the guest lists no such session
export async function readPreparedGeneration(
  deps: SessionCheckDeps,
  options: ReadPreparedGenerationOptions,
): Promise<string | Refused | null> {
  const session = options.sessions.find((item) => item.name === options.name);

  if (session === undefined) {
    return null;
  }

  const generation = session.executionGeneration || undefined;

  const refusal = await checkRecordedSession(deps, options.impId, generation, options.name);

  return refusal ?? session.executionGeneration;
}
