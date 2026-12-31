import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// Each value goes over as it is stored, one that impd can't read too, because such a policy already
// lets nothing out.
export const MIGRATION_097_ADD_EGRESS_POLICIES: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`
      CREATE TABLE egress_policies (
        imp_id TEXT NOT NULL PRIMARY KEY REFERENCES imps(id) ON DELETE CASCADE,
        mode TEXT NOT NULL,
        allow TEXT NOT NULL
      )
    `.execute(db);

    await sql`
      INSERT INTO egress_policies (imp_id, mode, allow)
      SELECT id, egress_policy, egress_allow FROM imps
    `.execute(db);
  },
};
