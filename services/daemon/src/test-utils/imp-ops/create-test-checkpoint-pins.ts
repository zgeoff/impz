import { createFiles } from '../../core/files/create-files';
import { createOpenTables } from '../../core/tables/create-open-tables';
import { createTransactions } from '../../core/tables/create-transactions';
import { openTableCatalog } from '../../core/tables/open-table-catalog';
import { createCheckpointPins } from '../../features/checkpoints/create-checkpoint-pins';
import declarations from '../../features/checkpoints/tables.json' with { type: 'json' };
import type { ImpDatabase } from '../../platform/db/open-database';

// The pins of checkpoints on a database that no impd runs on.
export async function createTestCheckpointPins(db: ImpDatabase) {
  const columns = Object.fromEntries(declarations.map((table) => [table.name, table.columns]));

  const catalog = await openTableCatalog(db, columns, []);

  const transactions = createTransactions(db);

  const pins = createCheckpointPins({
    openTables: createOpenTables(catalog, transactions),
    files: createFiles(transactions),
  });

  return { ...pins, transact: transactions.transact };
}
