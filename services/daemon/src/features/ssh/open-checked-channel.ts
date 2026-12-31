import { toSettledResult } from '@zgeoff/std';
import type { ServerChannel } from 'ssh2';
import type { GuestChannels, LoginCalls, OpenFailure } from './types';

// Opens a channel back to the client for a login that may still reach the imp. A client that has
// nothing to answer with refuses it.
export async function openCheckedChannel(
  calls: Pick<LoginCalls, 'checkAccess'>,
  open: () => Promise<ServerChannel>,
  formatFailure: GuestChannels['formatFailure'],
): Promise<ServerChannel | OpenFailure> {
  const refused = await calls.checkAccess();

  if (refused !== null) {
    return refused;
  }

  const opened = await toSettledResult(open());

  return opened.status === 'fulfilled'
    ? opened.value
    : { kind: 'failed', code: 'CHANNEL_REFUSED', reason: formatFailure(opened.reason) };
}
