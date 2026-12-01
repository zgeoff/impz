import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A VM is named by its ID alone. The adoption finds the VM of a row that an older impd wrote with
// no ID from the process scan and the pid file, so it needs no pid in the row.
export const MIGRATION_050_DROP_IMP_PID: Migration = {
  async up(db: Kysely<NoTables>) {
    await db.schema.alterTable('imps').dropColumn('pid').execute();
  },
};
