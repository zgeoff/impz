import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { loadOrCreateHostKey, readFingerprint, setupSshDir } from './load-or-create-host-key';
import { startSshGateway } from './ssh-gateway';
import type { SshGateway, SshGatewayDeps } from './ssh-gateway';

export function createSsh() {
  return { part: { name: 'ssh' as const }, open: startSsh };
}

interface SshSettings {
  readonly port: number | null;
  readonly dataDir: string;
}

// Every interface of the container's own network namespace, so both the
// tailnet (tailscale0) and the published port for local use reach the gateway.
const LISTEN_HOST = '0.0.0.0';

async function startSsh(
  settings: SshSettings,
  deps: Omit<SshGatewayDeps, 'hostKey'>,
): Promise<SshGateway | null> {
  const port = settings.port;

  if (port === null) {
    return null;
  }

  try {
    const sshDir = setupSshDir(settings.dataDir);
    const hostKey = loadOrCreateHostKey(sshDir);

    const gateway = await startSshGateway({ ...deps, hostKey }, port, LISTEN_HOST);

    getImpdLogger('ssh').info('ssh on :{port}, host key {hostKey}', {
      port: String(gateway.port),
      hostKey: readFingerprint(hostKey),
    });

    return gateway;
  } catch (error) {
    getImpdLogger('ssh').warning('not started on :{port}: {error}', {
      port: String(port),
      error: getErrorMessage(error),
    });

    return null;
  }
}
