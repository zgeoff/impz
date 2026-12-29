import { parseImpRef } from '@impz/api';
import type { ImpRef } from '@impz/api';
import type { Principal } from '../platform/caller/types';
import type { ImpRecord } from '../platform/db/list-imps';
import { buildForbiddenError, buildNotFoundError } from '../platform/errors/build-not-found-error';
import { checkAccess } from '../services/access/check-access';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { readAuditFilter } from './read-audit-filter';
import { buildNamedAttributes } from './require-call-access';

const AUDIT_LIMIT = 100;

interface AuditRoutesDeps {
  readonly imps: Pick<RouterDeps['imps'], 'readImpRecord' | 'listImpRecords'>;
  readonly audit: Pick<RouterDeps['audit'], 'listCalls'>;
  readonly broker: Pick<RouterDeps['broker'], 'listAudit' | 'listRefused'>;
}

export function createAuditRoutes(os: RpcImplementer, deps: AuditRoutesDeps) {
  return {
    list: os.audit.list.handler(async (context) => {
      const imp = await requireReadable(deps, context.context, context.input.name, true);
      const isVisible = await readAuditFilter(deps, context.context, context.input.name);

      return deps.broker.listAudit(imp?.id ?? null, context.input.limit ?? AUDIT_LIMIT, isVisible);
    }),
    refused: os.audit.refused.handler(async (context) => {
      const imp = await requireReadable(deps, context.context, context.input.name, true);
      const isVisible = await readAuditFilter(deps, context.context, context.input.name);

      return deps.broker.listRefused(
        imp?.id ?? null,
        context.input.limit ?? AUDIT_LIMIT,
        isVisible,
      );
    }),
    calls: os.audit.calls.handler(async (context) => {
      const imp = await requireReadable(deps, context.context, context.input.name, false);
      const isVisible = await readAuditFilter(deps, context.context, context.input.name);

      return deps.audit.listCalls(
        readCallsRef(imp, context.input.name),
        context.input.limit ?? AUDIT_LIMIT,
        isVisible,
      );
    }),
  };
}

// The imp a reference names. A named imp that the caller may not read is NOT_FOUND, as when the
// reference has no imp; so is a reference to none when `mustExist`, for a listing by the imp's ID.
async function requireReadable(
  deps: Pick<AuditRoutesDeps, 'imps'>,
  sight: Readonly<{ principal: Principal; nowMs: number }>,
  name: string | undefined,
  mustExist: boolean,
): Promise<ImpRecord | undefined> {
  if (name === undefined) {
    return undefined;
  }

  const record = await deps.imps.readImpRecord(name);

  const decision = checkAccess({
    principal: sight.principal,
    scope: 'read',
    target: {
      on: 'imps',
      imps: [buildNamedAttributes(name, parseImpRef(name), record)],
      becomes: null,
    },
    now: sight.nowMs,
  });

  if (decision.allowed) {
    if (mustExist && record === undefined) {
      throw buildNotFoundError('imp', name);
    }

    return record;
  }

  throw decision.reason === 'imp_out_of_scope'
    ? buildNotFoundError('imp', name)
    : buildForbiddenError(decision.message, decision.reason, decision.closest);
}

// The rows of the imp the caller was cleared to read, by its ID, so a later imp under the same name
// shows none of them. A reference to no imp lists the rows that recorded it.
function readCallsRef(imp: ImpRecord | undefined, name: string | undefined): ImpRef | null {
  if (imp !== undefined) {
    return { kind: 'id', id: imp.id };
  }

  return name === undefined ? null : parseImpRef(name);
}
