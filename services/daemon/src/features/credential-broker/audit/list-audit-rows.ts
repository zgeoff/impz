import { LabelsSchema } from '@impz/api';
import { listVisibleRows } from '@impz/shared/records/list-visible-rows';
import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../../../core/tables/types';
import type { Rows } from '../generated-tables';
import type { AuditQuery, BrokerTables } from './types';

type AuditRow = Rows['own']['broker_audit'];

export function listAuditRows(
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
            owner:
              row.imp_owner_iss === null || row.imp_owner_sub === null
                ? null
                : { iss: row.imp_owner_iss, sub: row.imp_owner_sub },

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
