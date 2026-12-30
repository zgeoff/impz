import type { ImpAttributes } from '@impz/api';
import type { Principal } from '../platform/caller/types';
import { readImpById } from '../platform/db/list-imps';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { buildNotFoundError } from '../platform/errors/build-not-found-error';
import type { ResolvedImps } from '../services/access/types';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { requireResolvedTarget, requireWriteTarget } from './require-resolved-imp';

export function createMoveRoutes(
  os: RpcImplementer,
  deps: RouterDeps,
  canReadImp: (
    viewer: Readonly<{ principal: Readonly<Principal>; nowMs: number }>,
    imp: Readonly<ImpAttributes>,
  ) => boolean,
) {
  return {
    send: os.moves.send.handler((context) =>
      deps.moves.sendSet(readWriteTarget(context), context.input.to, context.context.requireLive),
    ),

    // a status of a reference to no imp reads as no move, as a status of a moved-away imp does
    status: os.moves.status.handler(async (context) => {
      const imp = context.context.imps['name'];

      const target: ImpTarget =
        imp === undefined ? { kind: 'none', name: context.input.name } : { kind: 'resolved', imp };

      const status = await deps.moves.readStatus(target);

      if (imp === undefined || !status.receive) {
        return status;
      }

      const current = await readImpById(deps.db, imp.id);
      const live = await context.context.requireLive();

      if (
        !current ||
        current.name !== imp.name ||
        current.project !== imp.project ||
        current.moveState !== 'receiving' ||
        current.moveTicketId !== status.receive.ticketId ||
        !canReadImp(live, toImpAttributes(current))
      ) {
        throw buildNotFoundError('imp', context.input.name);
      }

      return status;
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
    readonly scope: Parameters<typeof requireWriteTarget>[0]['scope'];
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
