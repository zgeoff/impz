import { openStandaloneSecretTables } from '../../impd/open-standalone-secret-tables';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readSecret } from '../../services/secrets-and-grants/storage/read-secret';

// The secret as its row holds it, for a test that has a database and no secrets service.
export async function readStoredSecret(db: ImpDatabase, name: string) {
  const storage = await openStandaloneSecretTables(db);

  return readSecret(storage, name);
}
