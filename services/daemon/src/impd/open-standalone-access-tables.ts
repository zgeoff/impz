import type { LoggedDatabase } from '../core/events/open-imp-database';
import { createOpenTables } from '../core/tables/create-open-tables';
import { createTransactions } from '../core/tables/create-transactions';
import { openTableCatalog } from '../core/tables/open-table-catalog';
import type { Trx } from '../core/tables/types';
import { listCopiedImps } from '../core/write-imp/list-copied-imps';
import { openAccessTables } from '../services/access/open-access-tables';
import type { AccessTables } from '../services/access/storage/types';
import accessDeclarations from '../services/access/tables.json' with { type: 'json' };
import { createTokenSecrets } from '../services/secrets-and-grants/create-token-secrets';
import { openSecretTables } from '../services/secrets-and-grants/storage/open-secret-tables';
import secretDeclarations from '../services/secrets-and-grants/tables.json' with { type: 'json' };
import { buildImpdLog } from './build-impd-log';

// For a database that impd's own table core doesn't run on, such as the copy inside a backup.
export async function openStandaloneAccessTables(db: LoggedDatabase): Promise<AccessTables> {
  const columns = Object.fromEntries(
    [...accessDeclarations, ...secretDeclarations].map((table) => [table.name, table.columns]),
  );

  const catalog = await openTableCatalog(db, columns, []);

  const transactions = createTransactions(db);

  const core = {
    openTables: createOpenTables(catalog, transactions),
    transact: transactions.transact,
    log: buildImpdLog('api'),
    listImps: (_which: 'all', trx: Trx) => listCopiedImps(transactions.read(trx)),
  };

  return openAccessTables({ ...core, ...createTokenSecrets(openSecretTables(core)) });
}
