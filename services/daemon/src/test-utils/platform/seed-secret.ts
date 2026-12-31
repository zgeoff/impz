import type { NewSecret } from '../../services/secrets-and-grants/storage/types';
import { createSecret } from '../../services/secrets-and-grants/storage/upsert-secret';
import type { SeedDeps } from './types';

// A secret stored with the time of the database's clock, as the secret store stores one.
export function seedSecret(deps: SeedDeps, secret: Readonly<NewSecret>) {
  return createSecret(deps.db, secret);
}
