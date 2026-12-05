import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { buildForbiddenError, buildNotFoundError } from '../platform/errors/build-not-found-error';
import { buildUnknownImp } from '../platform/principal/build-unknown-imp';
import { decide } from '../platform/principal/decide';
import type { Principal } from '../platform/principal/types';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';

const AUDIT_LIMIT = 100;

export function createAuditRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    list: os.audit.list.handler(async (context) => {
      await requireReadable(deps, context.context, context.input.name);

      return deps.broker.listAudit(
        context.input.name ?? null,
        context.input.limit ?? AUDIT_LIMIT,
        toListPatterns(context.input.name, context.context.caller.imps),
      );
    }),
    refused: os.audit.refused.handler(async (context) => {
      await requireReadable(deps, context.context, context.input.name);

      return deps.broker.listRefused(
        context.input.name ?? null,
        context.input.limit ?? AUDIT_LIMIT,
        toListPatterns(context.input.name, context.context.caller.imps),
      );
    }),
    calls: os.audit.calls.handler(async (context) => {
      await requireReadable(deps, context.context, context.input.name);

      return deps.audit.listCalls(
        context.input.name ?? null,
        context.input.limit ?? AUDIT_LIMIT,
        toListPatterns(context.input.name, context.context.caller.imps),
      );
    }),
  };
}

// a named imp that the caller may not read is NOT_FOUND, as when the name has no imp
async function requireReadable(
  deps: Pick<RouterDeps, 'imps'>,
  sight: Readonly<{ principal: Principal; nowMs: number }>,
  name: string | undefined,
): Promise<void> {
  if (name === undefined) {
    return;
  }

  const record = await deps.imps.readImpRecord(name);

  const decision = decide({
    principal: sight.principal,
    scope: 'read',
    target: {
      on: 'imps',
      imps: [record === undefined ? buildUnknownImp(name) : toImpAttributes(record)],
      becomes: null,
    },
    now: sight.nowMs,
  });

  if (decision.allowed) {
    return;
  }

  throw decision.reason === 'imp_out_of_scope'
    ? buildNotFoundError('imp', name)
    : buildForbiddenError(decision.message, decision.reason, decision.closest);
}

// A named list is checked by decide() on its imp, so only an unnamed list needs the caller's
// patterns in its SQL.
function toListPatterns(
  name: string | undefined,
  patterns: readonly string[] | null,
): readonly string[] | null {
  return name === undefined ? patterns : null;
}
