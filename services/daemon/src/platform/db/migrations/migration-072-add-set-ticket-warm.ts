import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A warm set ticket records the limits of each part of its move and the system drive that the
// receiver approved at open, as JSON, so the fetch and the checks hold the sender to them.
export const MIGRATION_072_ADD_SET_TICKET_WARM: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`
      ALTER TABLE move_tickets ADD COLUMN "warm" text
        check (warm IS NULL OR (json_valid(warm) AND json_type(warm) = 'object'))
    `.execute(db);
  },
};
