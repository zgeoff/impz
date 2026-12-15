import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { requireResolvedImp } from './require-resolved-imp';

export function createExecRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    ticket: os.exec.ticket.handler(async (context) => {
      const imp = requireResolvedImp(context.context.imps, 'name', context.input.name);

      await context.context.requireLive();

      return { ...deps.execTickets.issue(imp.id, context.context.principal), impId: imp.id };
    }),
  };
}
