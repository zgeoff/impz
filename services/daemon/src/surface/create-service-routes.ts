import type { Principal } from '../platform/caller/types';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { isImpVisible } from '../services/access/principal/is-imp-visible';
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
    list: os.services.list.handler((context) => deps.imps.listServices(readTarget(context))),
    add: os.services.add.handler(async (context) => {
      const input = context.input;
      const imp = readManagedTarget(context);

      await deps.imps.addService(imp.target, input.service, {
        ...imp.rights,
        replace: input.replace ?? false,
        port: input.port,
      });

      return {};
    }),
    remove: os.services.remove.handler(async (context) => {
      const imp = readManagedTarget(context);

      await deps.imps.removeService(imp.target, context.input.service, imp.rights);

      return {};
    }),
    restart: os.services.restart.handler(async (context) => {
      const imp = readManagedTarget(context);

      await deps.imps.restartService(imp.target, context.input.service, imp.rights);

      return {};
    }),
    logs: os.services.logs.handler((context) =>
      deps.imps.openServiceLogs(readCallerTarget(context), {
        service: context.input.service,
        lines: context.input.lines ?? DEFAULT_LOG_LINES,
        follow: context.input.follow ?? false,
      }),
    ),
  };
}

// the imp the access check resolved
function readTarget(call: Readonly<{ context: { imps: ResolvedImps }; input: { name: string } }>) {
  return {
    kind: 'resolved',
    imp: requireResolvedImp(call.context.imps, 'name', call.input.name),
  } as const;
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
function readManagedTarget(call: Readonly<ServiceCall>) {
  const target = readCallerTarget(call);

  return {
    target,
    rights: {
      canManage: isImpVisible(
        call.context.principal,
        toImpAttributes(target.imp),
        'manage',
        call.context.nowMs,
      ),
    },
  };
}

// the same target, with the caller that its write checks
function readCallerTarget(call: Readonly<ServiceCall>) {
  return { ...readTarget(call), caller: call.context.principal };
}
