import {
  removeCheckedGrant as removeGrant,
  createCheckedGrant as writeGrant,
} from '../../platform/db/create-checked-grant';
import { createForkGrants as writeForkGrants } from '../../platform/db/create-fork-grants';
import type { ImpDatabase } from '../../platform/db/open-database';

export function createCheckedGrant(db: ImpDatabase, options: Parameters<typeof writeGrant>[1]) {
  return db.transaction().execute((trx) => writeGrant(trx, options));
}

export function removeCheckedGrant(
  db: ImpDatabase,
  id: string,
  secret: string,
  options: Parameters<typeof removeGrant>[3],
) {
  return db.transaction().execute((trx) => removeGrant(trx, id, secret, options));
}

export function createForkGrants(
  db: ImpDatabase,
  source: string,
  fork: string,
  authority: Parameters<typeof writeForkGrants>[3],
) {
  return db.transaction().execute((trx) => writeForkGrants(trx, source, fork, authority));
}
