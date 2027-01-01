import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { openStandaloneSecretTables } from '../../impd/open-standalone-secret-tables';
import { readSecret } from '../../services/secrets-and-grants/storage/read-secret';

// The secret as its row holds it, for a test that has a database and no secrets service.
export async function readStoredSecret(db: LoggedDatabase, name: string) {
  const storage = await openStandaloneSecretTables(db);

  return readSecret(storage, name);
}
