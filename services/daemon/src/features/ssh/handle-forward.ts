import { posix } from 'node:path';
import type { AcceptConnection, RejectConnection, ServerChannel } from 'ssh2';
import { isOpenFailure } from './create-login-calls';
import { runChannelRelay } from './run-channel-relay';
import type { ConnectionContext, GuestTarget } from './types';

const ADMINISTRATIVELY_PROHIBITED = 1;

// A forward to any host beyond the imp's own loopback would reach other guests, the host container
// or the network beyond.
const LOOPBACK_HOSTS: Readonly<Record<string, string>> = {
  localhost: '127.0.0.1',
  '127.0.0.1': '127.0.0.1',
  '::1': '[::1]',
};

export function resolveSocketTarget(socketPath: string, runDir: string): GuestTarget | null {
  const path = posix.normalize(posix.join('/', socketPath));

  return path.startsWith(runDir) ? null : { network: 'unix', address: path };
}

export function resolveTcpTarget(host: string, port: number): GuestTarget | null {
  const loopback = LOOPBACK_HOSTS[host.toLowerCase()];

  if (loopback === undefined || !Number.isInteger(port) || port < 1 || port > 65_535) {
    return null;
  }

  return { network: 'tcp', address: `${loopback}:${String(port)}` };
}

export async function handleForward(
  accept: AcceptConnection<ServerChannel>,
  reject: RejectConnection,
  target: GuestTarget | null,
  context: ConnectionContext,
): Promise<void> {
  if (target === null) {
    reject(ADMINISTRATIVELY_PROHIBITED);

    return;
  }

  const calls = context.calls;

  const printFailure = (reason: string) => {
    context.log.warn('forward to {address}: {error}', {
      imp: calls.name,
      address: target.address,
      error: reason,
    });
  };

  const guest = await calls.waitForGuest();

  const stream = isOpenFailure(guest) ? guest : await calls.openDial(target);

  if (isOpenFailure(stream)) {
    printFailure(stream.reason);
    reject();

    return;
  }

  try {
    await runChannelRelay(accept(), stream);
  } catch (error) {
    printFailure(context.channels.formatFailure(error));
  }
}
