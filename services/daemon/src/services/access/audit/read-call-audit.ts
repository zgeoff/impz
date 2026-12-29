import { parseImpRef } from '@impz/api';
import type { ImpRef } from '@impz/api';
import type { Principal } from '../../../platform/caller/types';
import type { ImpRecord } from '../../../platform/db/list-imps';
import type { ApiAudit } from './api-audit';
import { readAuditFilter } from './read-audit-filter';
import { requireAuditImp } from './require-audit-imp';

interface AuditDeps {
  readonly audit: Pick<ApiAudit, 'listCalls'>;
  readonly imps: {
    readonly readImpRecord: (name: string) => Promise<ImpRecord | undefined>;
    readonly listImpRecords: () => Promise<readonly ImpRecord[]>;
  };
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
  const imp = await requireAuditImp(deps.imps, caller, query.name, false);
  const isVisible = await readAuditFilter(deps, caller, query.name);

  return deps.audit.listCalls(readCallsRef(imp, query.name), query.limit ?? AUDIT_LIMIT, isVisible);
}

// The rows of the imp the caller was cleared to read, by its ID, so a later imp under the same name
// shows none of them. A reference to no imp lists the rows that recorded it.
function readCallsRef(imp: ImpRecord | undefined, name: string | undefined): ImpRef | null {
  if (imp !== undefined) {
    return { kind: 'id', id: imp.id };
  }

  return name === undefined ? null : parseImpRef(name);
}
