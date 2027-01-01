import type { LoggedDatabase } from '../core/events/open-imp-database';
import { createOpenTables } from '../core/tables/create-open-tables';
import { createTransactions } from '../core/tables/create-transactions';
import { openTableCatalog } from '../core/tables/open-table-catalog';
import { openSecretTables } from '../services/secrets-and-grants/storage/open-secret-tables';
import type { SecretTables } from '../services/secrets-and-grants/storage/types';
import declarations from '../services/secrets-and-grants/tables.json' with { type: 'json' };

// For a database that impd's own table core doesn't run on, such as the copy inside a backup.
export async function openStandaloneSecretTables(db: LoggedDatabase): Promise<SecretTables> {
  const columns = Object.fromEntries(declarations.map((table) => [table.name, table.columns]));

  const catalog = await openTableCatalog(db, columns, []);

  const transactions = createTransactions(db);

  return openSecretTables({
    openTables: createOpenTables(catalog, transactions),
    transact: transactions.transact,
  });
}
