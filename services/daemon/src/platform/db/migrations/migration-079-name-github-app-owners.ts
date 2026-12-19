import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A scope from before owners can't say which account its bare names meant, so its grant keeps no
// scope, and no repo pins, which were keyed by bare names. Its imp reaches no repo until its
// caller grants again.
export const MIGRATION_079_NAME_GITHUB_APP_OWNERS: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`
      UPDATE secrets SET github_app = json_remove(github_app, '$.installationId')
      WHERE github_app IS NOT NULL
    `.execute(db);

    await sql`
      UPDATE grants SET scope = NULL, repo_pins = NULL
      WHERE scope IS NOT NULL AND json_extract(scope, '$.owner') IS NULL
    `.execute(db);
  },
};
