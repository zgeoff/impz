import { createClaims } from '../../core/claims/create-claims';
import { createOpenTables } from '../../core/tables/create-open-tables';
import { createTransactions } from '../../core/tables/create-transactions';
import { openTableCatalog } from '../../core/tables/open-table-catalog';
import type { ImpID, Trx } from '../../core/tables/types';
import { createImpWriter } from '../../core/write-imp/create-imp-writer';
import { readCoreImp } from '../../core/write-imp/read-core-imp';
import type { ImpDatabase } from '../../platform/db/open-database';
import { createGrants } from '../../services/secrets-and-grants/grants/create-grants';
import { openSecretTables } from '../../services/secrets-and-grants/storage/open-secret-tables';
import declarations from '../../services/secrets-and-grants/tables.json' with { type: 'json' };

// The part of impd's table core that the secrets service runs on, with the grants service on it,
// for a test that boots no impd. The claims of its imps belong to nobody, so it accepts no claim
// token.
export async function createTestSecretCore(db: ImpDatabase) {
  const columns = Object.fromEntries(declarations.map((table) => [table.name, table.columns]));

  const catalog = await openTableCatalog(db, columns, []);

  const transactions = createTransactions(db);
  const activity = { isBusy: () => false, uses: () => ({}) };

  const writer = createImpWriter(transactions, activity, new Set(), {
    record: () => Promise.resolve(),
    requireToken: createClaims().requireToken,
  });

  const readImp = async (id: ImpID, trx: Trx) => {
    const current = await readCoreImp(transactions.read(trx), id, activity);

    return current?.imp ?? null;
  };

  const secretTables = openSecretTables({
    openTables: createOpenTables(catalog, transactions),
    transact: transactions.transact,
    readLegacyQueries: (trx: Trx) => transactions.read(trx),
  });

  const grants = createGrants({
    storage: secretTables,
    imps: { readImp, writeImp: writer.writeImp },
    onWritten: () => {},
    onApplied: () => Promise.resolve(),
  });

  return {
    transact: transactions.transact,
    imps: { ...writer, readImp },
    secretTables,
    grants,
  };
}
