import { sendPing, sendReidentify } from '../../agent-client/send-agent-request';
import type { Reidentity } from '../../agent-client/send-agent-request';
import type { ImpVmPaths } from '../../storage/vm-paths';
import { createVsockDial } from './create-vsock-dial';
import type { ReidentifiedGuest } from './types';

// Sends the guest its new identity, then pings it, so the caller can compare the boot ID of the
// answer with the one the agent reports from then on.
export async function sendIdentityToGuest(
  paths: ImpVmPaths,
  identity: Readonly<Reidentity>,
): Promise<ReidentifiedGuest> {
  const answeredBootId = await sendReidentify(createVsockDial(paths), identity);
  const ping = await sendPing(createVsockDial(paths));

  return { answeredBootId, pingedBootId: ping.bootId };
}
