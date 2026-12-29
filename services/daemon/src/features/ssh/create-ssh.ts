import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { loadOrCreateHostKey, readFingerprint, setupSshDir } from './load-or-create-host-key';
import { startSshGateway } from './ssh-gateway';
import type { SshGatewayDeps } from './ssh-gateway';

interface SshSetup {
  readonly settings: {
    readonly port: number | null;
    readonly dataDir: string;
  };
  readonly gateway: Omit<SshGatewayDeps, 'hostKey'>;
}

// Every interface of the container's own network namespace, so both the
// tailnet (tailscale0) and the published port for local use reach the gateway.
const LISTEN_HOST = '0.0.0.0';

export function createSsh(readSetup: () => SshSetup) {
  let warnings: readonly { readonly code: 'SSH_OFF'; readonly message: string }[] = [];

  const open = async (): Promise<(() => Promise<void>) | undefined> => {
    const setup = readSetup();
    const port = setup.settings.port;

    if (port === null) {
      return undefined;
    }

    try {
      const sshDir = setupSshDir(setup.settings.dataDir);
      const hostKey = loadOrCreateHostKey(sshDir);

      const gateway = await startSshGateway({ ...setup.gateway, hostKey }, port, LISTEN_HOST);

      getImpdLogger('ssh').info('ssh on :{port}, host key {hostKey}', {
        port: String(gateway.port),
        hostKey: readFingerprint(hostKey),
      });

      return gateway.stop;
    } catch (error) {
      const reason = getErrorMessage(error);

      getImpdLogger('ssh').warning('not started on :{port}: {error}', {
        port: String(port),
        error: reason,
      });

      warnings = [
        { code: 'SSH_OFF', message: `SSH_OFF: not started on :${String(port)}: ${reason}` },
      ];

      return undefined;
    }
  };

  return { name: 'ssh' as const, open, listWarnings: () => warnings };
}
