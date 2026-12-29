import { getErrorMessage } from '@impz/shared';
import type { BackgroundWork } from '@zgeoff/std';
import type { ImpRuntime } from '../../imps/imps/imp-runtime';
import type { ImpService } from '../../imps/imps/imp-service';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { AuthorizedKeys } from '../../platform/ssh/authorized-keys';
import type { ApiAudit } from '../../services/access/audit/api-audit';
import { withAuditedImpOpen } from '../../services/access/audit/with-audited-imp-open';
import { createLoginKeys } from '../../services/access/auth/login-keys';
import type { Revocations } from '../../services/access/auth/revocations';
import type { TokenStore } from '../../services/access/auth/token-store';
import type { SurfaceConfig } from '../surface-config';
import { loadOrCreateHostKey, readFingerprint, setupSshDir } from './load-or-create-host-key';
import { startSshGateway } from './ssh-gateway';
import type { SshGateway } from './ssh-gateway';

interface StartSshDeps {
  readonly config: Pick<SurfaceConfig, 'dataDir' | 'sshPort' | 'sshAuthorizedKeys'>;
  readonly authorizedKeys: AuthorizedKeys;
  readonly tokens: Pick<TokenStore, 'findSshKey'>;
  readonly revocations: Pick<Revocations, 'readSignal'>;
  readonly imps: Pick<
    ImpRuntime,
    'openGuest' | 'openExec' | 'openDial' | 'openListener' | 'openAccept'
  > &
    Pick<ImpService, 'readImpRecord'>;
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly background: Pick<BackgroundWork, 'run'>;
  readonly hostId: string;
  readonly now: () => number;
}

// Every interface of the container's own network namespace, so both the
// tailnet (tailscale0) and the published port for local use reach the gateway.
const LISTEN_HOST = '0.0.0.0';

export async function startSsh(deps: StartSshDeps): Promise<SshGateway | null> {
  const port = deps.config.sshPort;

  if (port === null) {
    return null;
  }

  const imps = deps.imps;

  try {
    const sshDir = setupSshDir(deps.config.dataDir);
    const hostKey = loadOrCreateHostKey(sshDir);

    const gateway = await startSshGateway(
      {
        hostKey,
        keys: createLoginKeys({
          findBound: deps.tokens.findSshKey,
          file: deps.config.sshAuthorizedKeys ? deps.authorizedKeys : null,
          hostId: deps.hostId,
        }),
        readRevocation: deps.revocations.readSignal,
        background: deps.background,
        now: deps.now,
        backend: {
          openGuest: imps.openGuest,
          openExec: (name, request, feature, who) =>
            withAuditedImpOpen(
              { audit: deps.audit, readImp: imps.readImpRecord, now: deps.now },
              {
                procedure: 'ssh',
                actor: who.actor,
                name,
                ...(who.caller !== undefined && { caller: who.caller }),
              },
              async (target) => {
                await who.requireAccess();

                return imps.openExec(name, request, feature, { ...target, signal: who.signal });
              },
            ),
          openDial: imps.openDial,
          openListener: imps.openListener,
          openAccept: imps.openAccept,
          readImp: imps.readImpRecord,
        },
      },
      port,
      LISTEN_HOST,
    );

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
