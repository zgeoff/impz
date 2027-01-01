import type { ApiCall, ImpRef } from '@impz/api';
import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { openStandaloneAccessTables } from '../../impd/open-standalone-access-tables';
import { listApiCalls as listStoredCalls } from '../../services/access/storage/list-api-calls';

export async function listApiCalls(
  db: LoggedDatabase,
  imp: Readonly<ImpRef> | null,
  limit: number,
  isVisible: Parameters<typeof listStoredCalls>[3],
): Promise<ApiCall[]> {
  const storage = await openStandaloneAccessTables(db);

  return listStoredCalls(storage, imp, limit, isVisible);
}
