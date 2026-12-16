import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// `seal_failures` and `seal_retry_at` (ms) drive the seal's backoff. `seal_deferred` is 1 for an
// artifact that the seal leaves alone until something waits for its digest.
export const MIGRATION_054_ADD_ARTIFACT_SEAL_STATE: Migration = {
  async up(db: Kysely<NoTables>) {
    await db.schema
      .alterTable('artifacts')
      .addColumn('seal_failures', 'integer', (column) => column.notNull().defaultTo(0))
      .execute();

    await db.schema.alterTable('artifacts').addColumn('seal_retry_at', 'integer').execute();

    await db.schema
      .alterTable('artifacts')
      .addColumn('seal_deferred', 'integer', (column) =>
        column
          .notNull()
          .defaultTo(0)
          .check(sql`seal_deferred IN (0, 1)`),
      )
      .execute();
  },
};
