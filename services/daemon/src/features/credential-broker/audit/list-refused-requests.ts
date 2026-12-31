import { formatImpRef } from '@impz/api';
import type { RefusedRequest } from '@impz/api';
import { listAuditRows } from './list-audit-rows';
import type { AuditQuery, BrokerTables } from './types';

export async function listRefusedRequests(
  storage: Pick<BrokerTables, 'tables'>,
  query: Readonly<AuditQuery>,
): Promise<RefusedRequest[]> {
  const rows = await listAuditRows(storage, query, 'refused');

  return rows.map((row) => {
    if (row.reason === null) {
      throw new Error(`broker audit row ${String(row.id)} was refused but has no reason`);
    }

    return {
      at: new Date(row.at),
      imp: formatImpRef({ project: row.imp_project, name: row.imp_name }),
      method: row.method,
      host: row.host,
      path: row.path,
      status: row.status,
      durationMs: row.duration_ms,
      reason: row.reason,
      detail: row.detail,
    };
  });
}
