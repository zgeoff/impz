import { sql } from 'kysely';
import type { Migration } from 'kysely/migration';

// The table starts empty, so a granted imp installs the certificate once more at its next start. The
// old mark can't fill it, because it never said which certificate a guest has.
export const MIGRATION_102_ADD_BROKER_TRUST: Migration = {
  async up(db) {
    await sql`
      CREATE TABLE broker_trust (
        imp_id TEXT NOT NULL PRIMARY KEY REFERENCES imps(id) ON DELETE CASCADE,
        certificate TEXT NOT NULL
      )
    `.execute(db);

    await sql`ALTER TABLE imps DROP COLUMN trust_pending`.execute(db);
  },
};
