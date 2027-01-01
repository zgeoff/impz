import { parseImpRef } from '@impz/api';
import type { ImpRef } from '@impz/api';
import type { Principal } from '../../../api/types';
import { isRefused } from '../../../core/tables/refused';
import type { ApiAudit } from './api-audit';
import { readAuditFilter } from './read-audit-filter';
import { readAuditImp } from './read-audit-imp';
import type { AuditImps } from './types';

interface AuditDeps {
  readonly audit: Pick<ApiAudit, 'listCalls'>;
  readonly imps: AuditImps;
}

interface AuditQuery {
  readonly name?: string | undefined;
  readonly limit?: number | undefined;
}

interface AuditCaller {
  readonly principal: Principal;
  readonly nowMs: number;
}

const AUDIT_LIMIT = 100;

export async function readCallAudit(deps: AuditDeps, caller: AuditCaller, query: AuditQuery) {
  const imp = await readAuditImp(deps.imps, caller, query.name, false);

  if (isRefused(imp)) {
    return imp;
  }

  const isVisible = await readAuditFilter(deps.imps, caller, query.name);

  return deps.audit.listCalls(readCallsRef(imp, query.name), query.limit ?? AUDIT_LIMIT, isVisible);
}

// The rows of the imp the caller was cleared to read, by its ID, so a later imp under the same name
// shows none of them. A reference to no imp lists the rows that recorded it.
function readCallsRef(
  imp: { readonly id: string } | null,
  name: string | undefined,
): ImpRef | null {
  if (imp !== null) {
    return { kind: 'id', id: imp.id };
  }

  return name === undefined ? null : parseImpRef(name);
}
