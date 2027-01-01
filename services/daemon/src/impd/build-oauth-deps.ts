import type { ImpDatabase } from '../platform/db/open-database';
import { toLegacyReach } from '../services/access/principal/to-legacy-reach';
import { buildImpdLog } from './build-impd-log';
import type { OAuthDeps } from './create-parts';

// What the OAuth server takes from impd's database and from access. The library opens its own tables
// on the same connection, so impd reads the library's row of a grant itself.
export function buildOAuthDeps(
  db: ImpDatabase,
): Pick<OAuthDeps, 'database' | 'readApprover' | 'toReach' | 'log'> {
  return {
    database: db,
    readApprover: async (grantID, live) => {
      const grant = await (live ?? db)
        .selectFrom('user')
        .select('approvedBy')
        .where('id', '=', grantID)
        .executeTakeFirst();

      return grant?.approvedBy ?? null;
    },
    toReach: toLegacyReach,
    log: buildImpdLog('oauth'),
  };
}
