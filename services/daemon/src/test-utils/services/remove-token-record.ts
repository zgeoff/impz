import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { openStandaloneAccessTables } from '../../impd/open-standalone-access-tables';
import { requireAnswer } from '../../impd/require-answer';
import { removeTokenRecord as removeStoredToken } from '../../services/access/storage/list-token-records';

export async function removeTokenRecord(db: LoggedDatabase, id: string): Promise<void> {
  const storage = await openStandaloneAccessTables(db);
  const refused = await removeStoredToken(storage, id);

  requireAnswer(refused);
}
