import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';

const AUDIT_LIMIT = 100;

interface AuditRoutesDeps {
  readonly access: Pick<RouterDeps['access'], 'readAuditView'>;
  readonly broker: Pick<RouterDeps['broker'], 'listAudit' | 'listRefused'>;
}

export function createAuditRoutes(os: RpcImplementer, deps: AuditRoutesDeps) {
  return {
    list: os.audit.list.handler(async (context) => {
      const view = await deps.access.readAuditView(context.context, context.input.name);

      return deps.broker.listAudit(
        view.imp?.id ?? null,
        context.input.limit ?? AUDIT_LIMIT,
        view.isVisible,
      );
    }),
    refused: os.audit.refused.handler(async (context) => {
      const view = await deps.access.readAuditView(context.context, context.input.name);

      return deps.broker.listRefused(
        view.imp?.id ?? null,
        context.input.limit ?? AUDIT_LIMIT,
        view.isVisible,
      );
    }),
  };
}
