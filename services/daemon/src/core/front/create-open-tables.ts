import { toRows } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import {
  listFeatureRows,
  removeFeatureRows,
  writeFeatureRow,
} from '../../platform/db/list-feature-rows';
import type { RowCondition } from '../../platform/db/list-feature-rows';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import type { OpenTables, Query, TableSet, Tables, TablesSpec } from '../types';
import { requireWritable } from './build-writable-imp';
import type { Transactions } from './create-transactions';
import { getOpenTrx } from './create-transactions';

// Reads and writes a feature's rows over impd's own database handle.
export function createOpenTables(
  db: ImpDatabase,
  transactions: Pick<Transactions, 'requireOutsideTrx'>,
): OpenTables {
  const owners = new Map<string, string>();

  return <T extends TableSet<T>>(spec: TablesSpec<T>): Tables<T> => {
    for (const table of Object.keys(spec.perImp)) {
      const owner = owners.get(table);

      invariant(owner === undefined, `${spec.feature} opens ${table}, which ${String(owner)} owns`);

      owners.set(table, spec.feature);
    }

    return {
      select: (table, trx) => {
        if (trx !== undefined) {
          return buildQuery(getOpenTrx(trx).db, table, []);
        }

        transactions.requireOutsideTrx();

        return buildQuery(db, table, []);
      },
      putFor: async (trx, imp, table, row) => {
        const fields = Object.entries({ ...row, impID: requireWritable(trx, imp).id });

        const columns = Object.fromEntries(
          fields.map(([field, value]) => [toColumn(field), value]),
        );

        await writeFeatureRow(getOpenTrx(trx).db, table, columns);
      },
      removeFor: async (trx, imp, table, where) => {
        const fields = Object.entries({ ...where, impID: requireWritable(trx, imp).id });

        const conditions = fields.map(([field, value]): RowCondition => ({
          column: toColumn(field),
          is: '=',
          value,
        }));

        await removeFeatureRows(getOpenTrx(trx).db, table, conditions);
      },
    };
  };
}

function buildQuery<Row>(
  db: ImpQueries,
  table: string,
  conditions: readonly RowCondition[],
): Query<Row> {
  return {
    where: (field, is, value) =>
      buildQuery(db, table, [...conditions, { column: toColumn(field), is, value }]),
    list: async () => {
      const rows = await listFeatureRows(db, table, conditions);

      return toRows<Row>(
        rows.map((row) =>
          Object.fromEntries(
            Object.entries(row).map(([column, value]) => [toField(column), value]),
          ),
        ),
      );
    },
  };
}

// impID is imp_id, and createdAt is created_at
function toColumn(field: string): string {
  return field.replace(/ID$/u, 'Id').replaceAll(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);
}

function toField(column: string): string {
  return column
    .replace(/_id$/u, 'ID')
    .replaceAll(/_[a-z]/gu, (match) => match.slice(1).toUpperCase());
}
