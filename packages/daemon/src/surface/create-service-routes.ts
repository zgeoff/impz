import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { isImpVisible } from '../platform/principal/is-imp-visible';
import type { Principal } from '../platform/principal/types';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import type { ResolvedImps } from './require-call-access';
import { requireResolvedImp } from './require-resolved-imp';

const DEFAULT_LOG_LINES = 100;

type ServiceRouteDeps = Readonly<{
  imps: Pick<
    RouterDeps['imps'],
    'listServices' | 'addService' | 'removeService' | 'restartService' | 'openServiceLogs'
  >;
}>;

export function createServiceRoutes(os: RpcImplementer, deps: ServiceRouteDeps) {
  return {
    list: os.services.list.handler((context) => deps.imps.listServices(readImp(context).target)),
    add: os.services.add.handler(async (context) => {
      const input = context.input;
      const imp = readImp(context);

      await deps.imps.addService(imp.target, input.service, {
        ...imp.rights,
        replace: input.replace ?? false,
      });

      return {};
    }),
    remove: os.services.remove.handler(async (context) => {
      const imp = readImp(context);

      await deps.imps.removeService(imp.target, context.input.service, imp.rights);

      return {};
    }),
    restart: os.services.restart.handler(async (context) => {
      const imp = readImp(context);

      await deps.imps.restartService(imp.target, context.input.service, imp.rights);

      return {};
    }),
    logs: os.services.logs.handler((context) =>
      deps.imps.openServiceLogs(readImp(context).target, {
        service: context.input.service,
        lines: context.input.lines ?? DEFAULT_LOG_LINES,
        follow: context.input.follow ?? false,
      }),
    ),
  };
}

interface ServiceCall {
  readonly context: {
    readonly imps: ResolvedImps;
    readonly principal: Principal;
    readonly nowMs: number;
  };
  readonly input: { readonly name: string };
}

// the imp the access check resolved, and whether the caller may also manage it
function readImp(call: Readonly<ServiceCall>) {
  const imp = requireResolvedImp(call.context.imps, 'name', call.input.name);

  return {
    target: { kind: 'resolved', imp } as const,
    rights: {
      canManage: isImpVisible(
        call.context.principal,
        toImpAttributes(imp),
        'manage',
        call.context.nowMs,
      ),
    },
  };
}
