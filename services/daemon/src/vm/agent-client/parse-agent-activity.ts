import type { JsonValue } from '@bufbuild/protobuf';
import { ActivitySchema, SessionInfoSchema, decodeAgentMessage } from '@impz/agent-protocol';
import type { Activity, SessionInfo } from '@impz/agent-protocol';
import { hasAgentNameForms } from './has-agent-name-forms';
import { isAgentSessionState } from './is-agent-session-state';

export type AgentActivity = Activity & { readonly hasSessionList?: false };

export function parseAgentActivity(json: JsonValue): AgentActivity {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    return decodeAgentMessage(ActivitySchema, json);
  }

  const { sessions, ...counts } = json;
  const activity = decodeAgentMessage(ActivitySchema, counts);

  // A bad session is dropped rather than the whole answer, because the watchdog reads any answer as
  // a sign of life.
  if (!Array.isArray(sessions)) {
    return { ...activity, hasSessionList: false };
  }

  activity.sessions = sessions.flatMap((entry) => parseSession(entry));

  return activity;
}

function parseSession(entry: JsonValue): SessionInfo[] {
  try {
    const session = decodeAgentMessage(SessionInfoSchema, entry);

    return hasAgentNameForms(session) && isAgentSessionState(session.state) ? [session] : [];
  } catch {
    return [];
  }
}
