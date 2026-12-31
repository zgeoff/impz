import { LabelsSchema } from '@impz/api';
import type { AuditEntry, RefusedRequest } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../../../core/tables/types';
import { listVisibleRows } from '../../../platform/db/list-visible-rows';
import type { AuditedImpRef } from '../../../platform/db/list-visible-rows';
import { toImpOwner } from '../../../platform/db/to-imp-owner';
import type { Rows } from '../generated-tables';
import type { BrokerTables } from './types';

export interface AuditQuery {
  // null lists the rows of every imp
  readonly impID: string | null;
  readonly limit: number;

  // null: the caller may see every row
  readonly isVisible: ((imp: AuditedImpRef) => boolean) | null;
}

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
      imp: row.imp_name,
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
      imp: row.imp_name,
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

type AuditRow = Rows['own']['broker_audit'];

function listAuditRows(
  storage: Pick<BrokerTables, 'tables'>,
  query: Readonly<AuditQuery>,
  kind: 'sent' | 'refused',
): Promise<AuditRow[]> {
  const isVisible = query.isVisible;
  const ofKind = kind === 'sent' ? '=' : '!=';

  const isRowVisible =
    isVisible === null
      ? null
      : (row: AuditRow) =>
          isVisible({
            id: row.impID,
            name: row.imp_name,
            project: row.imp_project,
            owner: toImpOwner(row.imp_owner_iss, row.imp_owner_sub),

            // parsed only when read, because a scan passes up to 100,000 rows and most are of live imps
            get labels() {
              return row.imp_labels === null ? {} : LabelsSchema.parse(JSON.parse(row.imp_labels));
            },
          });

  return listVisibleRows(
    async (beforeID, size) => {
      const base = storage.tables
        .select()
        .from('broker_audit')
        .where('reason', ofKind, null)
        .orderBy('id', 'desc')
        .limit(size);

      const named =
        query.impID === null ? base : base.where('impID', '=', toTagged<ImpID>(query.impID));

      const page = await (beforeID === null ? named : named.where('id', '<', beforeID)).list();

      return [...page];
    },
    isRowVisible,
    query.limit,
  );
}
