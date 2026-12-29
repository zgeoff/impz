import { parseImpRef } from '@impz/api';
import { formatPrincipal } from '../../platform/caller/format-principal';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import {
  buildForbiddenError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import type { ApiAudit, AuditedImp, toAuditedImp } from '../../services/access/audit/api-audit';
import type { withAuditedImpOpen } from '../../services/access/audit/with-audited-imp-open';
import type { buildNamedAttributes } from '../../services/access/build-named-attributes';
import type { isImpVisible } from '../../services/access/principal/is-imp-visible';
import type { TunnelAccess, TunnelImps, TunnelListenSpec } from './types';

interface TunnelAccessDeps {
  readonly imps: TunnelImps;
  readonly buildNamedAttributes: typeof buildNamedAttributes;
  readonly isImpVisible: typeof isImpVisible;
  readonly toAuditedImp: typeof toAuditedImp;
  readonly withAuditedImpOpen: typeof withAuditedImpOpen;
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly now: () => number;
}

export function createTunnelAccess(deps: TunnelAccessDeps): TunnelAccess {
  const auditDeps = { audit: deps.audit, readImp: deps.imps.readImpRecord, now: deps.now };

  return (caller, signal) => {
    const principal = caller.principal;
    let audited: AuditedImp | null = null;
    let startedAt = 0;

    return {
      recordRefusal: (procedure, name, error) => {
        deps.audit.record(
          {
            procedure,
            actor: principal,
            imp: audited ?? deps.toAuditedImp(name, undefined),
            startedAt,
          },
          error,
        );
      },
      readImpId: async (name) => {
        startedAt = deps.now();

        const found = await deps.imps.readImpRecord(name);

        const record = found?.claim?.isHidden === true ? undefined : found;

        audited = deps.toAuditedImp(name, record);

        const isAllowed = deps.isImpVisible(
          principal,
          deps.buildNamedAttributes(name, parseImpRef(name), record),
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
      openDial: (impId, target, reference) => {
        const port = target.address.split(':').at(-1) ?? '';

        const call = {
          procedure: `tunnel:${port}`,
          actor: principal,
          name: impId,
          caller: principal,
        };

        return deps.withAuditedImpOpen(auditDeps, call, (imp) =>
          deps.imps.openDial(impId, target, 'tunnel', bindTarget(imp, reference, signal)),
        );
      },
      openListener: (impId, spec, reference) => {
        const where = 'port' in spec ? String(spec.port) : readListenPath(spec);

        const call = {
          procedure: `reverse:${where}`,
          actor: principal,
          name: impId,
          caller: principal,
        };

        return deps.withAuditedImpOpen(auditDeps, call, (imp) =>
          deps.imps.openListener(impId, spec, null, bindTarget(imp, reference, signal)),
        );
      },
      openAccept: async (impId, listener, connection, reference) => {
        const imp = await readAcceptTarget(deps.imps, impId);

        const target =
          reference === undefined
            ? { ...imp, signal }
            : { ...bindTarget(imp, reference, signal), caller: principal };

        return deps.imps.openAccept(target, listener, connection, 'tunnel');
      },
    };
  };
}

function bindTarget(
  target: Readonly<ImpTarget>,
  reference: string,
  signal: AbortSignal,
): ImpTarget {
  return target.kind === 'resolved'
    ? { ...target, reference, signal }
    : { ...target, name: reference, signal };
}

function readListenPath(spec: TunnelListenSpec): string {
  return spec.network === 'unix' ? (spec.path ?? 'auto') : spec.network;
}

// The imp a listener's client connects from, read again by its ID; an ID of no imp opens none.
async function readAcceptTarget(
  imps: Pick<TunnelImps, 'readImpRecord'>,
  impId: string,
): Promise<ImpTarget> {
  const record = await imps.readImpRecord(impId);

  return record === undefined ? { kind: 'none', name: impId } : { kind: 'resolved', imp: record };
}
