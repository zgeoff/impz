import { sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const MIGRATION_095_ADD_ENDED_SESSIONS: Migration = {
  async up(db) {
    await sql`
      CREATE TABLE ended_sessions (
        id TEXT NOT NULL PRIMARY KEY CHECK (id <> ''),
        expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > 0)
      )
    `.execute(db);
  },
};
