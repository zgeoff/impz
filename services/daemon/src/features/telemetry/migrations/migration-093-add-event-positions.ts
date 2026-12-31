import { sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const MIGRATION_093_ADD_EVENT_POSITIONS: Migration = {
  async up(db) {
    await sql`
      CREATE TABLE event_positions (
        id TEXT NOT NULL PRIMARY KEY CHECK (id = 'export'),
        position TEXT NOT NULL CHECK (position <> '')
      )
    `.execute(db);
  },
};
