import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { openStandaloneAccessTables } from '../../impd/open-standalone-access-tables';
import { listTokenRecords as listStoredTokens } from '../../services/access/storage/list-token-records';
import type { TokenRecord } from '../../services/access/storage/list-token-records';

export async function listTokenRecords(db: LoggedDatabase): Promise<TokenRecord[]> {
  const storage = await openStandaloneAccessTables(db);

  return listStoredTokens(storage);
}
