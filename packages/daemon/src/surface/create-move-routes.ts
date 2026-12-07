import type { ImpTarget } from '../platform/db/read-imp-by-target';
import type { Principal } from '../platform/principal/types';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import type { ResolvedImps } from './require-call-access';
import { requireResolvedTarget, requireWriteTarget } from './require-resolved-imp';

export function createMoveRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    prepare: os.moves.prepare.handler((context) =>
      deps.moves.prepare(readWriteTarget(context), {
        stop: context.input.stop === true,
        force: context.input.force === true,
        targetStorage: context.input.targetStorage ?? 'xfs',
        target: context.input.target ?? null,
      }),
    ),
    facts: os.moves.facts.handler(async (context) => {
      await context.context.requireLive();

      return deps.moves.readFacts();
    }),
    receive: os.moves.receive.handler(async (context) => {
      await context.context.requireLive();

      return deps.moves.issueTicket(
        context.input.name,
        context.input.project ?? null,
        context.input.bytes,
        context.input.warm,
      );
    }),
    send: os.moves.send.handler(async (context) => {
      await context.context.requireLive();

      return deps.moves.send(readTarget(context), context.input.to, context.input.ticket);
    }),

    // a status of a reference to no imp reads as no move, as a status of a moved-away imp does
    status: os.moves.status.handler((context) => {
      const imp = context.context.imps['name'];

      const target: ImpTarget =
        imp === undefined ? { kind: 'none', name: context.input.name } : { kind: 'resolved', imp };

      return deps.moves.readStatus(target);
    }),
    reissue: os.moves.reissue.handler(async (context) => {
      await context.context.requireLive();

      return deps.moves.reissueTicket(context.input.name);
    }),
    resume: os.moves.resume.handler(async (context) => {
      await context.context.requireLive();

      return deps.moves.resume(readTarget(context), context.input.ticket);
    }),
    abort: os.moves.abort.handler(async (context) => {
      await context.context.requireLive();

      return deps.moves.abort(readTarget(context));
    }),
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
