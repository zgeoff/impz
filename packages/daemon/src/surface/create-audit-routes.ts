import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { buildForbiddenError, buildNotFoundError } from '../platform/errors/build-not-found-error';
import { buildUnknownImp } from '../platform/principal/build-unknown-imp';
import { decide } from '../platform/principal/decide';
import type { Principal } from '../platform/principal/types';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { readAuditFilter } from './read-audit-filter';

const AUDIT_LIMIT = 100;

interface AuditRoutesDeps {
  readonly imps: Pick<RouterDeps['imps'], 'readImpRecord' | 'listImpRecords'>;
  readonly audit: Pick<RouterDeps['audit'], 'listCalls'>;
  readonly broker: Pick<RouterDeps['broker'], 'listAudit' | 'listRefused'>;
}

export function createAuditRoutes(os: RpcImplementer, deps: AuditRoutesDeps) {
  return {
    list: os.audit.list.handler(async (context) => {
      await requireReadable(deps, context.context, context.input.name);

      const isVisible = await readAuditFilter(deps, context.context, context.input.name);

      return deps.broker.listAudit(
        context.input.name ?? null,
        context.input.limit ?? AUDIT_LIMIT,
        isVisible,
      );
    }),
    refused: os.audit.refused.handler(async (context) => {
      await requireReadable(deps, context.context, context.input.name);

      const isVisible = await readAuditFilter(deps, context.context, context.input.name);

      return deps.broker.listRefused(
        context.input.name ?? null,
        context.input.limit ?? AUDIT_LIMIT,
        isVisible,
      );
    }),
    calls: os.audit.calls.handler(async (context) => {
      await requireReadable(deps, context.context, context.input.name);

      const isVisible = await readAuditFilter(deps, context.context, context.input.name);

      return deps.audit.listCalls(
        context.input.name ?? null,
        context.input.limit ?? AUDIT_LIMIT,
        isVisible,
      );
    }),
  };
}

// a named imp that the caller may not read is NOT_FOUND, as when the name has no imp
async function requireReadable(
  deps: Pick<AuditRoutesDeps, 'imps'>,
  sight: Readonly<{ principal: Principal; nowMs: number }>,
  name: string | undefined,
): Promise<void> {
  if (name === undefined) {
    return;
  }

  const record = await deps.imps.readImpRecord(name);

  const decision = decide({
    principal: sight.principal,
    scope: 'read',
    target: {
      on: 'imps',
      imps: [record === undefined ? buildUnknownImp(name) : toImpAttributes(record)],
      becomes: null,
    },
    now: sight.nowMs,
  });

  if (decision.allowed) {
    return;
  }

  throw decision.reason === 'imp_out_of_scope'
    ? buildNotFoundError('imp', name)
    : buildForbiddenError(decision.message, decision.reason, decision.closest);
}
