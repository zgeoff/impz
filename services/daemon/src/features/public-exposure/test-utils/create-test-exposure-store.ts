import type { LoggedDatabase } from '../../../core/events/open-imp-database';
import { createOpenTables } from '../../../core/tables/create-open-tables';
import { createTransactions } from '../../../core/tables/create-transactions';
import { openTableCatalog } from '../../../core/tables/open-table-catalog';
import { createExposureStore } from '../create-exposure-store';
import declarations from '../tables.json' with { type: 'json' };

// The store on a database alone, for a test that boots no impd, with the transactions it writes in.
export async function createTestExposureStore(db: LoggedDatabase) {
  const columns = Object.fromEntries(declarations.map((table) => [table.name, table.columns]));

  const catalog = await openTableCatalog(db, columns, []);

  const transactions = createTransactions(db);
  const store = createExposureStore({ openTables: createOpenTables(catalog, transactions) });

  return { transactions, store };
}
