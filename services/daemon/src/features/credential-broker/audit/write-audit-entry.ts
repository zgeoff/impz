import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../../../core/tables/types';
import type { AuditedImpFields } from '../../../platform/db/list-visible-rows';
import type { BrokerTables, NewAuditEntry } from './types';

/* @internal */
export const AUDIT_ROWS_PER_IMP = 1000;

/* @internal */
export const AUDIT_ROWS = 100_000;

// A new row pushes one row past a cap at most. The rest is for a cap that a release lowers.
const MAX_REMOVED = 10;

// `imp` is null for an imp that was gone before the request began.
export async function writeAuditEntry(
  storage: BrokerTables,
  entry: NewAuditEntry,
  imp: AuditedImpFields | null,
): Promise<void> {
  const tables = storage.tables;
  const impID = toTagged<ImpID>(entry.impId);

  await storage.transact(async (trx) => {
    // append removes by the distance between IDs, so one busy imp would remove the rows of the
    // others; the caps below count rows
    await tables.append(
      trx,
      'broker_audit',
      {
        impID,
        imp_name: entry.impName,
        imp_project: imp?.project ?? null,
        imp_owner_iss: imp?.owner?.iss ?? null,
        imp_owner_sub: imp?.owner?.sub ?? null,
        imp_labels: imp === null ? null : JSON.stringify(imp.labels),
        secret_name: entry.secretName,
        at: entry.at.getTime(),
        method: entry.method,
        host: entry.host,
        path: entry.path,
        status: entry.status,
        request_bytes: entry.requestBytes,
        response_bytes: entry.responseBytes,
        duration_ms: entry.durationMs,
        reason: entry.reason,
        detail: entry.detail ?? null,
      },
      Number.MAX_SAFE_INTEGER,
    );

    const newest = tables.select(trx).from('broker_audit').orderBy('id', 'desc');
    const sameKind = entry.reason === null ? '=' : '!=';

    const pastImpCap = await newest
      .where('impID', '=', impID)
      .where('reason', sameKind, null)
      .limit(MAX_REMOVED, AUDIT_ROWS_PER_IMP)
      .list();

    for (const row of pastImpCap) {
      await tables.remove(trx, 'broker_audit', { id: row.id });
    }

    const pastCap = await newest.limit(MAX_REMOVED, AUDIT_ROWS).list();

    for (const row of pastCap) {
      await tables.remove(trx, 'broker_audit', { id: row.id });
    }
  });
}
