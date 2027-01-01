import { toSettledResult } from '@zgeoff/std';
import { toSeenSessions } from '../../../vm/agent-client/seen-session';
import type { SeenSession } from '../../../vm/agent-client/seen-session';
import { sendActivity } from '../../../vm/agent-client/send-agent-request';
import type { AgentDial } from '../../drivers/vm/types';

// The sessions of a running guest, all detached, for the memory it sleeps with. An agent that
// doesn't answer, or keeps no list, leaves the ones that impd saw last.
export async function readSeenSessions(
  dial: AgentDial,
  now: () => number,
  readLastSeen: () => readonly SeenSession[],
): Promise<readonly SeenSession[]> {
  const activity = await toSettledResult(sendActivity(dial));

  const seen =
    activity.status === 'fulfilled' && activity.value.hasSessionList !== false
      ? toSeenSessions(activity.value.sessions, new Date(now()))
      : readLastSeen();

  return seen.map((session) => toDetached(session));
}

function toDetached(session: SeenSession): SeenSession {
  return { ...session, attached: false };
}
