import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// An image stored before guest architectures was built on an x86_64 host.
export const MIGRATION_048_ADD_IMAGE_ARCH: Migration = {
  async up(db: Kysely<NoTables>) {
    await db.schema
      .alterTable('images')
      .addColumn('arch', 'text', (column) => column.notNull().defaultTo('x86_64'))
      .execute();
  },
};
