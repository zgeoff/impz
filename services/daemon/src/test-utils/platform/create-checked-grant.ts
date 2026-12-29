import {
  removeCheckedGrant as removeGrant,
  createCheckedGrant as writeGrant,
} from '../../platform/db/create-checked-grant';
import { createForkGrants as writeForkGrants } from '../../platform/db/create-fork-grants';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { LiveGuard } from '../../platform/db/types';

export function createCheckedGrant(
  db: ImpDatabase,
  input: Parameters<typeof writeGrant>[1] & { readonly guard?: LiveGuard },
) {
  const { guard, ...options } = input;

  return db.transaction().execute(async (trx) => {
    const live = await guard?.(trx);

    return writeGrant(trx, { ...options, live });
  });
}

export function removeCheckedGrant(
  db: ImpDatabase,
  id: string,
  secret: string,
  input: Parameters<typeof removeGrant>[3] & { readonly guard?: LiveGuard },
) {
  const { guard, ...options } = input;

  return db.transaction().execute(async (trx) => {
    const live = await guard?.(trx);

    return removeGrant(trx, id, secret, { ...options, live });
  });
}

export function createForkGrants(
  db: ImpDatabase,
  source: string,
  fork: string,
  authority: Parameters<typeof writeForkGrants>[3],
) {
  return db.transaction().execute((trx) => writeForkGrants(trx, source, fork, authority));
}
