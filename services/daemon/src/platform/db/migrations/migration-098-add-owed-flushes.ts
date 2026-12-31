import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

export const MIGRATION_098_ADD_OWED_FLUSHES: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`
      CREATE TABLE owed_flushes (
        id TEXT NOT NULL PRIMARY KEY,
        lease_id TEXT NOT NULL,
        peer_lease_id TEXT
      )
    `.execute(db);
  },
};
