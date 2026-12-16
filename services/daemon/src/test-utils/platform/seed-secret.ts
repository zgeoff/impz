import type { NewSecret } from '../../platform/db/create-checked-grant';
import { createSecret } from '../../platform/db/create-checked-grant';
import type { SeedDeps } from './types';

// A secret stored with the time of the database's clock, as the secret store stores one.
export function seedSecret(deps: SeedDeps, secret: Readonly<NewSecret>) {
  return createSecret(deps.db, secret, deps.db.log.now());
}
