import type { Principal } from '../platform/principal/types';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { readImpAllowed } from './read-imp-allowed';

const DEFAULT_LOG_LINES = 100;

type ServiceRouteDeps = Readonly<{
  imps: Pick<
    RouterDeps['imps'],
    | 'readImpRecord'
    | 'listServices'
    | 'addService'
    | 'removeService'
    | 'restartService'
    | 'openServiceLogs'
  >;
}>;

export function createServiceRoutes(os: RpcImplementer, deps: ServiceRouteDeps) {
  const readRights = async (
    sight: Readonly<{ principal: Principal; nowMs: number }>,
    name: string,
  ) => ({
    canManage: await readImpAllowed(deps.imps, {
      principal: sight.principal,
      name,
      scope: 'manage',
      nowMs: sight.nowMs,
    }),
  });

  return {
    list: os.services.list.handler((context) => deps.imps.listServices(context.input.name)),
    add: os.services.add.handler(async (context) => {
      const input = context.input;

      const rights = await readRights(context.context, input.name);

      await deps.imps.addService(input.name, input.service, {
        ...rights,
        replace: input.replace ?? false,
      });

      return {};
    }),
    remove: os.services.remove.handler(async (context) => {
      const rights = await readRights(context.context, context.input.name);

      await deps.imps.removeService(context.input.name, context.input.service, rights);

      return {};
    }),
    restart: os.services.restart.handler(async (context) => {
      const rights = await readRights(context.context, context.input.name);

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
