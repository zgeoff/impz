import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// The ID of the VM that an imp's pid names. A VM that an older impd started gets its ID when impd
// adopts it.
export const MIGRATION_049_ADD_IMP_VM_ID: Migration = {
  async up(db: Kysely<NoTables>) {
    await db.schema.alterTable('imps').addColumn('vm_id', 'text').execute();
  },
};
