import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A staged imp records the ticket that created it. One from before takes the ticket that names it
// only when exactly one does, since a guess between two could hand one move's copy to another;
// with none recorded, the imp keeps the rules from before.
export const MIGRATION_069_ADD_IMP_MOVE_TICKET: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`ALTER TABLE imps ADD COLUMN "move_ticket_id" text`.execute(db);

    await sql`
      UPDATE imps SET move_ticket_id = (
        SELECT id FROM move_tickets WHERE move_tickets.imp_id = imps.id
      )
      WHERE move_state = 'receiving'
        AND (SELECT count(*) FROM move_tickets WHERE move_tickets.imp_id = imps.id) = 1
    `.execute(db);
  },
};
