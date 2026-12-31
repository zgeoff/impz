import { getErrorMessage } from '@impz/shared';
import type { SshSettings } from './read-ssh-config';
import { startSshGateway } from './ssh-gateway';
import type { SshDeps } from './types';

interface CreateSshDeps extends SshDeps {
  readonly settings: Pick<SshSettings, 'sshPort'> & { readonly dataDir: string };
}

// Every interface of the container's own network namespace, so both the
// tailnet (tailscale0) and the published port for local use reach the gateway.
const LISTEN_HOST = '0.0.0.0';

export function createSsh(deps: CreateSshDeps) {
  let warnings: readonly { readonly code: 'SSH_OFF'; readonly message: string }[] = [];

  const open = async (): Promise<(() => Promise<void>) | undefined> => {
    const port = deps.settings.sshPort;

    if (port === null) {
      return undefined;
    }

    try {
      const hostKey = deps.loadHostKey(deps.settings.dataDir);

      const gateway = await startSshGateway(
        { ...deps, hostKey: hostKey.privateKey },
        port,
        LISTEN_HOST,
      );

      deps.log.info('ssh on :{port}, host key {hostKey}', {
        port: String(gateway.port),
        hostKey: hostKey.fingerprint,
      });

      return gateway.stop;
    } catch (error) {
      const reason = getErrorMessage(error);

      deps.log.warn('not started on :{port}: {error}', {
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
