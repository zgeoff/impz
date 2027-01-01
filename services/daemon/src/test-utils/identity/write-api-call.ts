import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { openStandaloneAccessTables } from '../../impd/open-standalone-access-tables';
import { writeApiCall as writeStoredCall } from '../../services/access/storage/list-api-calls';
import type { NewApiCall } from '../../services/access/storage/list-api-calls';

export async function writeApiCall(db: LoggedDatabase, call: NewApiCall): Promise<void> {
  const storage = await openStandaloneAccessTables(db);

  await writeStoredCall(storage, call);
}
