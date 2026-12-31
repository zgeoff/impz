import { createOpenTables } from '../../../core/tables/create-open-tables';
import { createTransactions } from '../../../core/tables/create-transactions';
import { openTableCatalog } from '../../../core/tables/open-table-catalog';
import type { ImpDatabase } from '../../../platform/db/open-database';
import declarations from '../tables.json' with { type: 'json' };
import { openSecretTables } from './open-secret-tables';
import type { SecretTableSource, SecretTables } from './types';

const opened = new WeakMap<ImpDatabase, Promise<SecretTables>>();

// A database copy or standalone store has no daemon table catalog.
export async function resolveSecretTables(source: SecretTableSource): Promise<SecretTables> {
  if ('tables' in source) {
    return source;
  }

  const existing = opened.get(source);

  if (existing !== undefined) {
    return existing;
  }

  const opening = openStandaloneTables(source);

  opened.set(source, opening);

  try {
    return await opening;
  } catch (error) {
    opened.delete(source);
    throw error;
  }
}

async function openStandaloneTables(db: ImpDatabase): Promise<SecretTables> {
  const columns = Object.fromEntries(declarations.map((table) => [table.name, table.columns]));

  const catalog = await openTableCatalog(db, columns, []);

  const transactions = createTransactions(db);

  return openSecretTables({
    openTables: createOpenTables(catalog, transactions),
    transact: transactions.transact,
    readLegacyQueries: (trx) => transactions.read(trx),
  });
}
