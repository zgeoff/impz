import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

export const MIGRATION_080_ADD_IMP_SERVICE_PORTS: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`
      ALTER TABLE imps ADD COLUMN "service_ports" text default '{}' not null
        check (json_valid("service_ports") and json_type("service_ports") = 'object')
    `.execute(db);
  },
};
