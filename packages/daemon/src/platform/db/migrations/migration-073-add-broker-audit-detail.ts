import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A refused request can say why in words beyond its reason, such as GitHub's status and message for
// a failed mint.
export const MIGRATION_073_ADD_BROKER_AUDIT_DETAIL: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`ALTER TABLE broker_audit ADD COLUMN "detail" text`.execute(db);
  },
};
