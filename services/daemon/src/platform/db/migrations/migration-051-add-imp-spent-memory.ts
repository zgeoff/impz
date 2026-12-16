import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// The `createdAt` of the sleep memory that a guest resumed from. A guest that has run may have
// written the disk, so a memory with this stamp never restores again. A later sleep writes a memory
// with another stamp, so nothing clears the column.
export const MIGRATION_051_ADD_IMP_SPENT_MEMORY: Migration = {
  async up(db: Kysely<NoTables>) {
    await db.schema.alterTable('imps').addColumn('spent_memory_at', 'integer').execute();
  },
};
