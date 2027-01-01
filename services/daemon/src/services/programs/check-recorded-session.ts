import type { Refused } from '../../core/tables/refused';
import type { SessionCheckDeps } from './types';

// refuses a run of a session that Programs has no record of setting up
export async function checkRecordedSession(
  deps: SessionCheckDeps,
  impId: string,
  generation: string | undefined,
  name: string,
): Promise<Refused | null> {
  const isRecorded =
    generation === undefined ? false : await deps.preparedSessions.probe(impId, generation);

  return isRecorded
    ? null
    : deps.buildSetUpRefusal(
        `session ${name} was started without the set-up; end it and start another`,
      );
}
