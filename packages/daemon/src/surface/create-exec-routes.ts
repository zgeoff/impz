import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { requireResolvedImp } from './require-resolved-imp';

export function createExecRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    ticket: os.exec.ticket.handler((context) => {
      const imp = requireResolvedImp(context.context.imps, 'name', context.input.name);

      return deps.execTickets.issue(imp.id, context.context.principal);
    }),
  };
}
