import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// The triggers of a view go with it, and the rows that both views showed stay in `file_holds`.
export const MIGRATION_103_DROP_ARTIFACT_VIEWS: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`DROP VIEW artifact_tags`.execute(db);
    await sql`DROP VIEW artifact_holders`.execute(db);
  },
};
