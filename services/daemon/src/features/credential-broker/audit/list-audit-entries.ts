import { formatImpRef } from '@impz/api';
import type { AuditEntry } from '@impz/api';
import { listAuditRows } from './list-audit-rows';
import type { AuditQuery, BrokerTables } from './types';

export async function listAuditEntries(
  storage: Pick<BrokerTables, 'tables'>,
  query: Readonly<AuditQuery>,
): Promise<AuditEntry[]> {
  const rows = await listAuditRows(storage, query, 'sent');

  return rows.map((row) => {
    if (row.secret_name === null || row.method === null || row.host === null || row.path === null) {
      throw new Error(`broker audit row ${String(row.id)} was sent but lacks a field`);
    }

    return {
      at: new Date(row.at),
      imp: formatImpRef({ project: row.imp_project, name: row.imp_name }),
      secret: row.secret_name,
      method: row.method,
      host: row.host,
      path: row.path,
      status: row.status,
      requestBytes: row.request_bytes,
      responseBytes: row.response_bytes,
      durationMs: row.duration_ms,
    };
  });
}
