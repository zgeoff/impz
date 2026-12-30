import type { SessionInfo } from '@impz/agent-protocol';
import { sendActivity } from './send-agent-request';
import type { StreamGuest } from './types';
import { withConnectFailure } from './with-connect-failure';

interface ReadOptions {
  // the call that needs the list, for the error of a guest that can't be reached
  readonly op: 'exec' | 'session.attach';
  readonly signal: AbortSignal | undefined;
}

export async function readAgentSessions(
  guest: StreamGuest,
  options: ReadOptions,
): Promise<readonly SessionInfo[]> {
  const activity = await withConnectFailure({ imp: guest.name, op: options.op }, () =>
    sendActivity(guest.dial, undefined, options.signal),
  );

  return activity.sessions;
}
