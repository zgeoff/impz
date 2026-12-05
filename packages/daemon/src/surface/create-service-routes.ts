import type { Principal } from '../platform/principal/types';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { readImpAllowed } from './read-imp-allowed';

const DEFAULT_LOG_LINES = 100;

export function createServiceRoutes(os: RpcImplementer, deps: RouterDeps) {
  const readRights = async (principal: Principal, name: string) => ({
    canManage: await readImpAllowed(deps.imps, {
      principal,
      name,
      scope: 'manage',
      nowMs: deps.now(),
    }),
  });

  return {
    list: os.services.list.handler((context) => deps.imps.listServices(context.input.name)),
    add: os.services.add.handler(async (context) => {
      const input = context.input;

      const rights = await readRights(context.context.principal, input.name);

      await deps.imps.addService(input.name, input.service, {
        ...rights,
        replace: input.replace ?? false,
      });

      return {};
    }),
    remove: os.services.remove.handler(async (context) => {
      const rights = await readRights(context.context.principal, context.input.name);

      await deps.imps.removeService(context.input.name, context.input.service, rights);

      return {};
    }),
    restart: os.services.restart.handler(async (context) => {
      const rights = await readRights(context.context.principal, context.input.name);

      await deps.imps.restartService(context.input.name, context.input.service, rights);

      return {};
    }),
    logs: os.services.logs.handler((context) =>
      deps.imps.openServiceLogs(context.input.name, {
        service: context.input.service,
        lines: context.input.lines ?? DEFAULT_LOG_LINES,
        follow: context.input.follow ?? false,
      }),
    ),
  };
}
