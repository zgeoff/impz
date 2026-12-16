import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A sleep artifact that loses its tag when a guest resumes from it says what the column said. A
// sleeping imp whose stamp lies within a minute of its sleep had its memory resumed, and boots cold
// next. An older stamp belongs to a memory that a later sleep replaced.
export const MIGRATION_056_DROP_IMP_SPENT_MEMORY: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`
      UPDATE imps
      SET state = 'stopped', vm_id = NULL, slept_at = NULL, next_boot_cause = 'wake_fallback'
      WHERE state = 'sleeping'
        AND spent_memory_at IS NOT NULL
        AND slept_at IS NOT NULL
        AND spent_memory_at >= slept_at - 60000
    `.execute(db);

    await db.schema.alterTable('imps').dropColumn('spent_memory_at').execute();
  },
};
