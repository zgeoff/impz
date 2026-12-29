import { createOpenTables } from '../../../core/tables/create-open-tables';
import { createTransactions } from '../../../core/tables/create-transactions';
import { openTableCatalog } from '../../../core/tables/open-table-catalog';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { removeTokenGrants } from '../../../platform/db/remove-token-grants';
import { openAccessTables } from '../open-access-tables';
import declarations from '../tables.json' with { type: 'json' };
import type { AccessTableSource, AccessTables } from './types';

const opened = new WeakMap<ImpDatabase, Promise<AccessTables>>();

// A database copy or standalone store has no daemon table catalog.
export async function resolveAccessTables(source: AccessTableSource): Promise<AccessTables> {
  if ('tables' in source) {
    return source;
  }

  const existing = opened.get(source);

  if (existing !== undefined) {
    return existing;
  }

  const opening = openStandaloneAccessTables(source);

  opened.set(source, opening);

  try {
    return await opening;
  } catch (error) {
    opened.delete(source);
    throw error;
  }
}

async function openStandaloneAccessTables(db: ImpDatabase): Promise<AccessTables> {
  const columns = Object.fromEntries(declarations.map((table) => [table.name, table.columns]));

  const catalog = await openTableCatalog(db, columns, []);

  const transactions = createTransactions(db);

  return openAccessTables({
    openTables: createOpenTables(catalog, transactions),
    transact: transactions.transact,
    readLegacyQueries: (trx) => transactions.read(trx),
    dropGrants: (trx, ids, names) => removeTokenGrants(transactions.read(trx), ids, names),
  });
}
