import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A row that an older impd wrote for a running VM names it by pid alone. The pid moves to a table
// that only the VM runtime reads, so the startup adoption still adopts the VM that the row names,
// and refuses any other, after the column goes.
export const MIGRATION_050_DROP_IMP_PID: Migration = {
  async up(db: Kysely<NoTables>) {
    await db.schema
      .createTable('imp_legacy_vms')
      .addColumn('imp_id', 'text', (column) =>
        column.primaryKey().references('imps.id').onDelete('cascade'),
      )
      .addColumn('pid', 'integer', (column) => column.notNull())
      .execute();

    await sql`
      INSERT INTO imp_legacy_vms (imp_id, pid)
      SELECT id, pid FROM imps WHERE state = 'running' AND pid IS NOT NULL AND vm_id IS NULL
    `.execute(db);

    await db.schema.alterTable('imps').dropColumn('pid').execute();
  },
};
