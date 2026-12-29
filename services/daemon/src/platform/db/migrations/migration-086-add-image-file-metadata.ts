import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

export const MIGRATION_086_ADD_IMAGE_FILE_METADATA: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`
      CREATE TABLE image_file_metadata (
        files_id TEXT NOT NULL PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
        ref TEXT NOT NULL,
        arch TEXT NOT NULL CHECK (arch IN ('x86_64', 'arm64'))
      )
    `.execute(db);
  },
};
