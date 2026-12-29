import { parseImpRef } from '@impz/api';
import type { TunnelAccess } from '../api/types';
import type { ImpService } from '../imps/imps/imp-service';
import { formatPrincipal } from '../platform/caller/format-principal';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import { buildForbiddenError, buildNotFoundError } from '../platform/errors/build-not-found-error';
import { toAuditedImp } from '../services/access/audit/api-audit';
import type { ApiAudit, AuditedImp } from '../services/access/audit/api-audit';
import { withAuditedImpOpen } from '../services/access/audit/with-audited-imp-open';
import { buildNamedAttributes } from '../services/access/build-named-attributes';
import { isImpVisible } from '../services/access/principal/is-imp-visible';
import type { ListenSpec } from '../vm/agent-client/open-listener';

interface TunnelSocketDeps {
  readonly imps: Pick<
    ImpService,
    'readImp' | 'readImpRecord' | 'openDial' | 'openListener' | 'openAccept'
  >;
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly now: () => number;
}

// The legacy imp service and caller checks supply the feature until openGuest and access take over.
export function createTunnelSocketRoute(deps: TunnelSocketDeps): TunnelAccess {
  const auditDeps = { audit: deps.audit, readImp: deps.imps.readImpRecord, now: deps.now };

  return (caller, signal) => {
    const principal = caller.principal;
    let audited: AuditedImp | null = null;
    let startedAt = 0;

    return {
      recordRefusal: (procedure, name, error) => {
        deps.audit.record(
          { procedure, actor: principal, imp: audited ?? toAuditedImp(name, undefined), startedAt },
          error,
        );
      },
      readImpId: async (name) => {
        startedAt = deps.now();

        const record = await deps.imps.readImpRecord(name);

        audited = toAuditedImp(name, record);

        const isAllowed = isImpVisible(
          principal,
          buildNamedAttributes(name, parseImpRef(name), record),
          'exec',
          deps.now(),
        );

        if (!isAllowed) {
          throw buildForbiddenError(
            `${formatPrincipal(principal)} may not open a tunnel into imp ${name}`,
          );
        }

        if (record === undefined) {
          throw buildNotFoundError('imp', name);
        }

        const imp = await deps.imps.readImp({ kind: 'resolved', imp: record });

        return imp.id;
      },
      openDial: (impId, target) => {
        const port = target.address.split(':').at(-1) ?? '';

        const call = {
          procedure: `tunnel:${port}`,
          actor: principal,
          name: impId,
          caller: principal,
        };

        return withAuditedImpOpen(auditDeps, call, (imp) =>
          deps.imps.openDial(impId, target, 'tunnel', { ...imp, signal }),
        );
      },
      openListener: (impId, spec) => {
        const where = 'port' in spec ? String(spec.port) : readListenPath(spec);

        const call = {
          procedure: `reverse:${where}`,
          actor: principal,
          name: impId,
          caller: principal,
        };

        return withAuditedImpOpen(auditDeps, call, (imp) =>
          deps.imps.openListener(impId, spec, null, { ...imp, signal }),
        );
      },
      openAccept: async (impId, listener, connection) => {
        const imp = await readAcceptTarget(deps.imps, impId);

        return deps.imps.openAccept({ ...imp, signal }, listener, connection, 'tunnel');
      },
    };
  };
}

function readListenPath(spec: ListenSpec): string {
  return spec.network === 'unix' ? (spec.path ?? 'auto') : spec.network;
}

// The imp a listener's client connects from, read again by its ID; an ID of no imp opens none.
async function readAcceptTarget(
  imps: Pick<ImpService, 'readImpRecord'>,
  impId: string,
): Promise<ImpTarget> {
  const record = await imps.readImpRecord(impId);

  return record === undefined ? { kind: 'none', name: impId } : { kind: 'resolved', imp: record };
}
