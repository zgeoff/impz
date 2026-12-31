import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A row keeps the owner and labels its imp had, so a grant on either still reaches the row after the
// imp is removed. A row from before this migration has neither.
export const MIGRATION_094_ADD_BROKER_AUDIT_OWNER_LABELS: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`ALTER TABLE broker_audit ADD COLUMN imp_owner_iss text`.execute(db);
    await sql`ALTER TABLE broker_audit ADD COLUMN imp_owner_sub text`.execute(db);
    await sql`ALTER TABLE broker_audit ADD COLUMN imp_labels text`.execute(db);
  },
};
