import type { ImpDatabase } from '../../platform/db/open-database';
import { requireLiveCredential } from '../../platform/db/require-live-credential';
import type { LiveCredential } from '../../platform/db/types';
import { createEvents } from '../events/create-events';
import { createFiles } from '../files/create-files';
import { createImpFollowers } from '../state/create-imp-followers';
import { createImpWriter } from '../write-imp/create-imp-writer';
import { readCoreImp, readCoreImps } from '../write-imp/read-core-imp';
import type { Activity } from '../write-imp/read-core-imp';
import { createOpenTables } from './create-open-tables';
import { createTransactions } from './create-transactions';
import { openTableCatalog } from './open-table-catalog';
import type { ColumnMaps, DeclaredOwners } from './open-table-catalog';
import type { TableMaps } from './table-rows';
import type { OpenTables, TableRows } from './tables';
import type { ImpID, Trx } from './types';

interface TableCoreOptions<Columns extends ColumnMaps> {
  readonly reservedLabels: readonly string[];
  readonly columns: Columns;
  readonly existing: readonly string[];
  readonly declaredOwners?: DeclaredOwners;
  readonly parts?: 'none' | undefined;
  readonly requiredOwners?: ReadonlySet<string>;
  readonly activity: Activity;
}

export async function openTableCore<const Columns extends ColumnMaps & TableMaps<Columns>>(
  db: ImpDatabase,
  options: TableCoreOptions<Columns>,
) {
  const catalog = await openTableCatalog(db, options.columns, options.existing, options);

  const transactions = createTransactions(db);
  const stream = createEvents(transactions, options.activity);
  const openTables: OpenTables<TableRows<Columns>> = createOpenTables(catalog, transactions);

  return {
    readViewImps: (ids: readonly string[]) =>
      readCoreImps(transactions.read(), ids, options.activity),
    imps: {
      followImps: createImpFollowers(db, options.activity),
      readImp: async (id: ImpID, trx: Trx) => {
        const current = await readCoreImp(transactions.read(trx), id, options.activity);

        return current?.imp ?? null;
      },
      ...createImpWriter(
        transactions,
        options.activity,
        new Set(options.reservedLabels),
        stream.record,
      ),
    },
    readCredential: (trx: Trx, principal: LiveCredential['principal'], nowMs: number) =>
      requireLiveCredential(transactions.read(trx), principal, nowMs),
    openTables,
    files: createFiles(transactions),
    requireOwners: catalog.requireOwners,
    readLegacyQueries: (trx: Trx) => transactions.read(trx),
    transact: transactions.transact,
    events: stream.events,
    appendChange: stream.appendChange,
  };
}
