import invariant from 'tiny-invariant';
import { isRefused } from '../../core/tables/refused';
import { openStandaloneSecretTables } from '../../impd/open-standalone-secret-tables';
import type { NewSecret, SecretRecord } from '../../services/secrets-and-grants/storage/types';
import { createSecret } from '../../services/secrets-and-grants/storage/upsert-secret';
import type { SeedDeps } from './types';

// A secret stored with the time of the database's clock, as the secret store stores one.
export async function seedSecret(
  deps: SeedDeps,
  secret: Readonly<NewSecret>,
): Promise<SecretRecord> {
  const storage = await openStandaloneSecretTables(deps.db);
  const made = await createSecret(storage, secret);

  invariant(made !== null && !isRefused(made), `Expected no secret named ${secret.name} yet.`);

  return made;
}
