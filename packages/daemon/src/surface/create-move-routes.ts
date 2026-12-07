import type { ImpTarget } from '../platform/db/read-imp-by-target';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import type { ResolvedImps } from './require-call-access';
import { requireResolvedTarget } from './require-resolved-imp';

export function createMoveRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    prepare: os.moves.prepare.handler((context) =>
      deps.moves.prepare(readTarget(context), {
        stop: context.input.stop === true,
        force: context.input.force === true,
        targetStorage: context.input.targetStorage ?? 'xfs',
        target: context.input.target ?? null,
      }),
    ),
    facts: os.moves.facts.handler(() => deps.moves.readFacts()),
    receive: os.moves.receive.handler((context) =>
      deps.moves.issueTicket(
        context.input.name,
        context.input.project ?? null,
        context.input.bytes,
        context.input.warm,
      ),
    ),
    send: os.moves.send.handler((context) =>
      deps.moves.send(readTarget(context), context.input.to, context.input.ticket),
    ),

    // a status of a reference to no imp reads as no move, as a status of a moved-away imp does
    status: os.moves.status.handler((context) => {
      const imp = context.context.imps['name'];

      const target: ImpTarget =
        imp === undefined ? { kind: 'none', name: context.input.name } : { kind: 'resolved', imp };

      return deps.moves.readStatus(target);
    }),
    reissue: os.moves.reissue.handler((context) => deps.moves.reissueTicket(context.input.name)),
    resume: os.moves.resume.handler((context) =>
      deps.moves.resume(readTarget(context), context.input.ticket),
    ),
    abort: os.moves.abort.handler((context) => deps.moves.abort(readTarget(context))),
  };
}

interface NamedCall {
  readonly context: { readonly imps: ResolvedImps };
  readonly input: { readonly name: string };
}

function readTarget(context: Readonly<NamedCall>): ImpTarget {
  return requireResolvedTarget(context.context.imps, 'name', context.input.name);
}
