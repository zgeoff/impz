import type { OpenImpDatabase } from '../../platform/db/open-database';
import { readAccessParts } from './read-access-parts';
import type { AccessParts } from './read-access-parts';

// A backup of version 1 keeps its secrets and tokens only in its copy of the database, which the
// open brings to the tables of this impd.
export async function readCopiedAccess(
  openDatabase: OpenImpDatabase,
  copyPath: string,
  now: () => number,
): Promise<AccessParts> {
  const copy = await openDatabase(copyPath, now);

  try {
    return await readAccessParts(copy);
  } finally {
    await copy.destroy();
  }
}
