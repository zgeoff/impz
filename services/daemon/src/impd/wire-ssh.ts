import type { BackgroundWork } from '@zgeoff/std';
import type { Config } from '../config';
import type { createSsh } from '../features/ssh/create-ssh';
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

interface SshWiring {
  readonly config: Pick<Config, 'dataDir' | 'sshPort' | 'sshAuthorizedKeys'>;
  readonly authorizedKeys: AuthorizedKeys;
  readonly tokens: Pick<TokenStore, 'findSshKey'>;
  readonly revocations: Pick<Revocations, 'readSignal'>;
  readonly imps: Pick<SshBackend, 'openGuest' | 'openDial' | 'openListener' | 'openAccept'> &
    Pick<ExecBackend, 'openExec'> & { readonly readImpRecord: SshBackend['readImp'] };
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly background: Pick<BackgroundWork, 'run'>;
  readonly hostId: string;
  readonly now: () => number;
}

export function wireSsh(ssh: ReturnType<typeof createSsh>, deps: SshWiring) {
  const imps = deps.imps;

  const keys = createLoginKeys({
    findBound: deps.tokens.findSshKey,
    file: deps.config.sshAuthorizedKeys ? deps.authorizedKeys : null,
    hostId: deps.hostId,
  });

  return ssh.open(
    { port: deps.config.sshPort, dataDir: deps.config.dataDir },
    {
      access: {
        readLoginKey: keys.readLoginKey,
        couldReach: (principal, user, ref, nowMs) =>
          isImpVisible(principal, buildNamedAttributes(user, ref, undefined), 'exec', nowMs),
        canExec: (principal, imp, nowMs) =>
          isImpVisible(principal, toImpAttributes(imp), 'exec', nowMs),
        readRevocation: deps.revocations.readSignal,
      },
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
  );
}
