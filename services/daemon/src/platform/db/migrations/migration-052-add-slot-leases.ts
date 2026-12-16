import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// One row holds a slot for one imp. `imp_id` has no foreign key: a lease that is retiring outlives
// its imp's row until its drains finish. impd writes each imp's first lease at start, because the
// link needs the subnet plan, which lives in config.
export const MIGRATION_052_ADD_SLOT_LEASES: Migration = {
  async up(db: Kysely<NoTables>) {
    await db.schema
      .createTable('slot_leases')
      .addColumn('slot', 'integer', (column) => column.primaryKey())
      .addColumn('imp_id', 'text', (column) => column.notNull().unique())
      .addColumn('lease_id', 'text', (column) => column.notNull())
      .addColumn('state', 'text', (column) =>
        column.notNull().check(sql`state IN ('claiming', 'open', 'retiring')`),
      )
      .addColumn('outside_ip', 'text', (column) => column.notNull())
      .addColumn('outside_ip6', 'text')
      .addColumn('link', 'text', (column) => column.notNull())
      .addColumn('attachment', 'text', (column) => column.notNull())
      .execute();

    await db.schema.alterTable('imps').addColumn('guest_link', 'text').execute();
  },
};
