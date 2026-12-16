import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A reissued move ticket records the ticket it replaces, so the staged copy's abort and commit reach
// the tickets of its own move and never another ticket that names the same imp ID.
export const MIGRATION_070_ADD_TICKET_REISSUED_FROM: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`ALTER TABLE move_tickets ADD COLUMN "reissued_from" text`.execute(db);
  },
};
