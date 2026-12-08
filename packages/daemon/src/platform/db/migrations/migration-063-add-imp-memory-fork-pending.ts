import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

export const MIGRATION_063_ADD_IMP_MEMORY_FORK_PENDING: Migration = {
  async up(db: Kysely<NoTables>) {
    await db.schema
      .alterTable('imps')
      .addColumn('memory_fork_pending', 'integer', (column) => column.notNull().defaultTo(0))
      .execute();
  },
};
