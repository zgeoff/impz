import type { ImpTarget } from '../platform/db/read-imp-by-target';
import type { Principal } from '../platform/principal/types';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import type { ResolvedImps } from './require-call-access';
import { requireResolvedTarget, requireWriteTarget } from './require-resolved-imp';

export function createMoveRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    send: os.moves.send.handler((context) =>
      deps.moves.sendSet(readWriteTarget(context), context.input.to, context.context.requireLive),
    ),

    // a status of a reference to no imp reads as no move, as a status of a moved-away imp does
    status: os.moves.status.handler((context) => {
      const imp = context.context.imps['name'];

      const target: ImpTarget =
        imp === undefined ? { kind: 'none', name: context.input.name } : { kind: 'resolved', imp };

      return deps.moves.readStatus(target);
    }),
    abort: os.moves.abort.handler((context) =>
      deps.moves.abort(readTarget(context), context.context.requireLive),
    ),
  };
}

interface NamedCall {
  readonly context: {
    readonly imps: ResolvedImps;
    readonly principal: Principal;
  };
  readonly input: { readonly name: string };
}

// the imp a writing call resolved to, with the caller its lock checks
function readWriteTarget(context: Readonly<NamedCall>): ImpTarget {
  return requireWriteTarget(context.context, 'name', context.input.name);
}

function readTarget(context: Readonly<NamedCall>): ImpTarget {
  return requireResolvedTarget(context.context.imps, 'name', context.input.name);
}
