import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// a row from before this migration stands for a disk that was a 32 GiB sparse file
const LEGACY_DISK_BYTES = 32 * 1024 ** 3;

export const MIGRATION_005_ADD_DISK_SIZES: Migration = {
  async up(db: Kysely<NoTables>) {
    await db.schema
      .alterTable('imps')

      .addColumn('disk_bytes', 'integer', (column) => column.notNull().defaultTo(LEGACY_DISK_BYTES))
      .execute();

    await db.schema
      .alterTable('imps')

      .addColumn('disk_grow_pending', 'integer', (column) => column.notNull().defaultTo(0))
      .execute();

    await db.schema
      .alterTable('checkpoints')

      .addColumn('disk_bytes', 'integer', (column) => column.notNull().defaultTo(LEGACY_DISK_BYTES))
      .execute();
  },
};
