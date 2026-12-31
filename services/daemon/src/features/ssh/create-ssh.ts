import { getErrorMessage } from '@impz/shared';
import { loadOrCreateHostKey, readFingerprint } from './load-or-create-host-key';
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
      const sshDir = deps.hostKeys.prepareFolder(deps.settings.dataDir);
      const hostKey = loadOrCreateHostKey(sshDir, deps.hostKeys.generateKey);

      const gateway = await startSshGateway({ ...deps, hostKey }, port, LISTEN_HOST);

      deps.log.info('ssh on :{port}, host key {hostKey}', {
        port: String(gateway.port),
        hostKey: readFingerprint(hostKey, deps.hostKeys.formatFingerprint),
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
