import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A move's staged imp records the ticket that created it, in the insert that creates it, so two
// tickets that name one imp ID never clean up or commit each other's copy. A staged imp from before
// takes the newest ticket that names it.
export const MIGRATION_069_ADD_IMP_MOVE_TICKET: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`ALTER TABLE imps ADD COLUMN "move_ticket_id" text`.execute(db);

    await sql`
      UPDATE imps SET move_ticket_id = (
        SELECT id FROM move_tickets WHERE move_tickets.imp_id = imps.id
        ORDER BY issued_at DESC LIMIT 1
      )
      WHERE move_state = 'receiving'
    `.execute(db);
  },
};
