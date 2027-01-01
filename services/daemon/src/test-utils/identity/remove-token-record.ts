import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { openStandaloneAccessTables } from '../../impd/open-standalone-access-tables';
import { removeTokenRecord as removeStoredToken } from '../../services/access/storage/list-token-records';

export async function removeTokenRecord(db: LoggedDatabase, id: string): Promise<void> {
  const storage = await openStandaloneAccessTables(db);

  await removeStoredToken(storage, id);
}
