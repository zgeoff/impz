import type { BackgroundWork } from '@zgeoff/std';
import type { Config } from '../config';
import { createSsh } from '../features/ssh/create-ssh';
import type { SshGatewayDeps } from '../features/ssh/ssh-gateway';
import type { SshBackend } from '../features/ssh/types';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import type { AuthorizedKeys } from '../platform/ssh/authorized-keys';
import type { ApiAudit } from '../services/access/audit/api-audit';
import { withAuditedImpOpen } from '../services/access/audit/with-audited-imp-open';
import { createLoginKeys } from '../services/access/auth/login-keys';
import type { Revocations } from '../services/access/auth/revocations';
import type { TokenStore } from '../services/access/auth/token-store';
import { buildNamedAttributes } from '../services/access/build-named-attributes';
import { isImpVisible } from '../services/access/principal/is-imp-visible';
import type { ExecBackend } from '../vm/guest-channels/exec-session';

interface SshAccessBindings {
  readonly authorizedKeys: AuthorizedKeys;
  readonly tokens: Pick<TokenStore, 'findSshKey'>;
  readonly revocations: Pick<Revocations, 'readSignal'>;
}

interface SshWiring {
  readonly access: SshAccessBindings;
  readonly imps: Pick<SshBackend, 'openGuest' | 'openDial' | 'openListener' | 'openAccept'> &
    Pick<ExecBackend, 'openExec'> & { readonly readImpRecord: SshBackend['readImp'] };
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly hostId: string;
}

interface SshHost {
  readonly background: Pick<BackgroundWork, 'run'>;
  readonly clock: { readonly now: () => number };
}

export function wireSsh(
  config: Pick<Config, 'dataDir' | 'sshPort' | 'sshAuthorizedKeys'>,
  host: SshHost,
  wiring: SshWiring,
) {
  const imps = wiring.imps;
  const now = host.clock.now;

  const keys = createLoginKeys({
    findBound: wiring.access.tokens.findSshKey,
    file: config.sshAuthorizedKeys ? wiring.access.authorizedKeys : null,
    hostId: wiring.hostId,
  });

  const gateway: Omit<SshGatewayDeps, 'hostKey'> = {
    access: {
      readLoginKey: keys.readLoginKey,
      couldReach: (principal, user, ref, nowMs) =>
        isImpVisible(principal, buildNamedAttributes(user, ref, undefined), 'exec', nowMs),
      canExec: (principal, imp, nowMs) =>
        isImpVisible(principal, toImpAttributes(imp), 'exec', nowMs),
      readRevocation: wiring.access.revocations.readSignal,
    },
    background: host.background,
    now,
    recordWakeRefusal: (call, error) => {
      wiring.audit.record({ ...call, procedure: 'ssh' }, error);
    },
    backend: {
      openGuest: imps.openGuest,
      openExec: (name, request, feature, who) =>
        withAuditedImpOpen(
          { audit: wiring.audit, readImp: imps.readImpRecord, now },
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
  };

  return createSsh({ settings: { port: config.sshPort, dataDir: config.dataDir }, gateway });
}
