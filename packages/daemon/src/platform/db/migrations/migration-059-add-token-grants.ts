import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// JSON access grants. A token from before grants has none, and its grants come from its scope and
// imps.
export const MIGRATION_059_ADD_TOKEN_GRANTS: Migration = {
  async up(db: Kysely<NoTables>) {
    await db.schema.alterTable('tokens').addColumn('grants', 'text').execute();
  },
};
