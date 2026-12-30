import { sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const MIGRATION_087_ADD_SESSION_STORAGE: Migration = {
  async up(db) {
    await sql`
      CREATE TABLE saved_sessions (
        imp_id TEXT NOT NULL PRIMARY KEY REFERENCES imps(id) ON DELETE CASCADE,
        run TEXT NOT NULL,
        sessions TEXT NOT NULL
      )
    `.execute(db);

    await sql`
      CREATE TABLE session_log_folders (
        imp_id TEXT NOT NULL PRIMARY KEY REFERENCES imps(id) ON DELETE CASCADE,
        folder TEXT NOT NULL UNIQUE CHECK (length(folder) = 32 AND folder NOT GLOB '*[^0-9a-f]*'),
        legacy INTEGER NOT NULL CHECK (legacy IN (0, 1))
      )
    `.execute(db);

    await sql`
      INSERT INTO session_log_folders (imp_id, folder, legacy)
      SELECT id, lower(hex(randomblob(16))), 1 FROM imps
      WHERE move_state IS NOT 'receiving'
    `.execute(db);
  },
};
