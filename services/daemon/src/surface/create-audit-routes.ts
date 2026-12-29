import { readAuditFilter } from '../services/access/audit/read-audit-filter';
import { readCallAudit } from '../services/access/audit/read-call-audit';
import { requireAuditImp } from '../services/access/audit/require-audit-imp';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';

const AUDIT_LIMIT = 100;

interface AuditRoutesDeps {
  readonly imps: Pick<RouterDeps['imps'], 'readImpRecord' | 'listImpRecords'>;
  readonly audit: Pick<RouterDeps['audit'], 'listCalls'>;
  readonly broker: Pick<RouterDeps['broker'], 'listAudit' | 'listRefused'>;
}

export function createAuditRoutes(os: RpcImplementer, deps: AuditRoutesDeps) {
  return {
    list: os.audit.list.handler(async (context) => {
      const imp = await requireAuditImp(deps.imps, context.context, context.input.name, true);
      const isVisible = await readAuditFilter(deps, context.context, context.input.name);

      return deps.broker.listAudit(imp?.id ?? null, context.input.limit ?? AUDIT_LIMIT, isVisible);
    }),
    refused: os.audit.refused.handler(async (context) => {
      const imp = await requireAuditImp(deps.imps, context.context, context.input.name, true);
      const isVisible = await readAuditFilter(deps, context.context, context.input.name);

      return deps.broker.listRefused(
        imp?.id ?? null,
        context.input.limit ?? AUDIT_LIMIT,
        isVisible,
      );
    }),
    calls: os.audit.calls.handler((call) => readCallAudit(deps, call.context, call.input)),
  };
}
