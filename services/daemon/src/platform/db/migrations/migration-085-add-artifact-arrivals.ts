import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

export const MIGRATION_085_ADD_ARTIFACT_ARRIVALS: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`
      CREATE TABLE artifact_arrivals (
        id TEXT NOT NULL PRIMARY KEY CHECK (id <> ''),
        stage_key TEXT NOT NULL UNIQUE CHECK (stage_key <> ''),
        storage_key TEXT NOT NULL UNIQUE CHECK (storage_key <> '' AND storage_key <> stage_key)
      )
    `.execute(db);
  },
};
