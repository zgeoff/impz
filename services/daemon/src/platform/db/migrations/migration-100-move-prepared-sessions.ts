import { sql } from 'kysely';
import type { Migration } from 'kysely/migration';

// A rename keeps every row, with its key and its tie to the imp.
export const MIGRATION_100_MOVE_PREPARED_SESSIONS: Migration = {
  async up(db) {
    await sql`ALTER TABLE broker_sessions RENAME TO prepared_sessions`.execute(db);
    await sql`ALTER TABLE prepared_sessions RENAME COLUMN at TO at_ms`.execute(db);
  },
};
