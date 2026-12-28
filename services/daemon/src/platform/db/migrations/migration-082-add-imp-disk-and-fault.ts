import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import * as z from 'zod';
import type { NoTables } from './no-tables';

export const MIGRATION_082_ADD_IMP_DISK_AND_FAULT: Migration = {
  async up(db: Kysely<NoTables>) {
    const invalid = await sql`
      SELECT id FROM imps
      WHERE oops_hold NOT IN (0, 1)
        OR (oops_boot_id IS NOT NULL AND (oops_hold = 0 OR typeof(oops_boot_id) <> 'text' OR trim(oops_boot_id) = ''))
      LIMIT 1
    `.execute(db);

    const [row] = invalid.rows;

    if (row !== undefined) {
      const imp = z.object({ id: z.string() }).parse(row);

      throw new Error(`invalid kernel fault hold for imp ${imp.id}`);
    }

    await db.schema
      .alterTable('imps')
      .addColumn('disk_changed_at_ms', 'integer', (column) => column.notNull().defaultTo(0))
      .execute();

    await db.schema.alterTable('imps').addColumn('host_fault_boot_id', 'text').execute();

    // The old daemon left a trigger that marks outside writes for a log reset. This backfill
    // leaves existing events valid. Suppress only its mark and keep any earlier outside write.
    const logged = await sql`
      SELECT 1 FROM sqlite_schema WHERE type='table' AND name='event_log_outside_writes'
    `.execute(db);

    if (logged.rows.length > 0) {
      await sql`
        CREATE TEMP TRIGGER skip_imp_backfill BEFORE INSERT ON main.event_log_outside_writes
        BEGIN SELECT RAISE(IGNORE); END
      `.execute(db);
    }

    await sql`
      UPDATE imps SET disk_changed_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER),
                      host_fault_boot_id = oops_boot_id
    `.execute(db);

    if (logged.rows.length > 0) {
      await sql`DROP TRIGGER temp.skip_imp_backfill`.execute(db);
    }
  },
};
