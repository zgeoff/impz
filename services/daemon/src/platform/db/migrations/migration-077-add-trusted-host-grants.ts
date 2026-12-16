import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A trusted host records whether an imp that it moves here over a set keeps its grants. Each host
// trusted before this migration keeps none.
export const MIGRATION_077_ADD_TRUSTED_HOST_GRANTS: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`
      ALTER TABLE trusted_issuers
        ADD COLUMN "is_grants_kept" integer not null default 0 check (is_grants_kept IN (0, 1))
    `.execute(db);
  },
};
