import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A grant of a github-app secret carries the repos its tokens cover, and the GitHub ID of each repo
// that its first mint found. A grant made before the column covered every repo of the installation.
export const MIGRATION_075_ADD_GRANT_SCOPE: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`ALTER TABLE grants ADD COLUMN "scope" text`.execute(db);
    await sql`ALTER TABLE grants ADD COLUMN "repo_pins" text`.execute(db);

    await sql`
      UPDATE grants
      SET scope = '{"kind":"github-app","repositories":"all"}'
      WHERE secret_name IN (SELECT name FROM secrets WHERE kind = 'github-app')
    `.execute(db);
  },
};
