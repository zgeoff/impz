import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { createFiles } from '../../core/files/create-files';
import { createOpenTables } from '../../core/tables/create-open-tables';
import { createTransactions } from '../../core/tables/create-transactions';
import { openTableCatalog } from '../../core/tables/open-table-catalog';
import { createCheckpointPins } from '../../features/checkpoints/create-checkpoint-pins';
import declarations from '../../features/checkpoints/tables.json' with { type: 'json' };
import { buildCheckpointStore } from '../../impd/build-checkpoint-store';

// The pins of checkpoints on a database that no impd runs on.
export async function createTestCheckpointPins(db: LoggedDatabase) {
  const columns = Object.fromEntries(declarations.map((table) => [table.name, table.columns]));

  const catalog = await openTableCatalog(db, columns, []);

  const transactions = createTransactions(db);
  const files = createFiles(transactions);

  const pins = createCheckpointPins({
    openTables: createOpenTables(catalog, transactions),
    files,
    store: buildCheckpointStore(db),
  });

  return { ...pins, files, transact: transactions.transact };
}
