import { createOpenTables } from '../../core/tables/create-open-tables';
import { createTransactions } from '../../core/tables/create-transactions';
import { openTableCatalog } from '../../core/tables/open-table-catalog';
import { openBrokerTables } from '../../features/credential-broker/audit/open-broker-tables';
import type { BrokerTables } from '../../features/credential-broker/audit/types';
import declarations from '../../features/credential-broker/tables.json' with { type: 'json' };
import type { ImpDatabase } from '../../platform/db/open-database';

// the broker's own tables of a database that a test opened or that a test impd runs on
export async function openTestBrokerTables(db: ImpDatabase): Promise<BrokerTables> {
  const columns = Object.fromEntries(declarations.map((table) => [table.name, table.columns]));

  const catalog = await openTableCatalog(db, columns, []);

  const transactions = createTransactions(db);

  return openBrokerTables({
    openTables: createOpenTables(catalog, transactions),
    transact: transactions.transact,
  });
}
