import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

export const MIGRATION_059_ADD_SECRET_GITHUB_APP: Migration = {
  async up(db: Kysely<NoTables>) {
    await db.schema.alterTable('secrets').addColumn('github_app', 'text').execute();
  },
};
