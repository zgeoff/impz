import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// Restoring the preceding release also installs these tables and trigger. Keep the
// original lineage when the host upgrades again.
export const MIGRATION_081_RETAIN_HANDOVERS: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`
      CREATE TABLE IF NOT EXISTS move_lineage (
        id integer PRIMARY KEY CHECK (id = 1),
        lineage text NOT NULL
      )
    `.execute(db);

    await sql`
      INSERT INTO move_lineage VALUES (1, lower(hex(randomblob(16))))
      ON CONFLICT(id) DO NOTHING
    `.execute(db);

    await sql`
      CREATE TABLE IF NOT EXISTS move_handovers (
        ticket_id text NOT NULL PRIMARY KEY,
        imp_id text NOT NULL,
        at_ms integer NOT NULL
      )
    `.execute(db);

    await sql`
      INSERT INTO move_handovers
      SELECT t.id, t.imp_id, o.at_ms
      FROM move_send_tickets t JOIN move_send_outcomes o ON o.ticket_id = t.id
      WHERE o.outcome = 'moved'
      ON CONFLICT(ticket_id) DO NOTHING
    `.execute(db);

    await sql`
      CREATE TRIGGER IF NOT EXISTS keep_handover BEFORE DELETE ON move_handovers
      BEGIN SELECT RAISE(ABORT, 'cannot remove handover history'); END
    `.execute(db);

    await sql`
      CREATE TRIGGER IF NOT EXISTS freeze_handover BEFORE UPDATE ON move_handovers
      BEGIN SELECT RAISE(ABORT, 'cannot edit handover history'); END
    `.execute(db);

    await sql`
      CREATE TRIGGER IF NOT EXISTS retain_handover AFTER INSERT ON move_send_outcomes
      WHEN NEW.outcome = 'moved'
      BEGIN
        INSERT INTO move_handovers VALUES (
          NEW.ticket_id, (SELECT imp_id FROM move_send_tickets WHERE id = NEW.ticket_id), NEW.at_ms
        );
      END
    `.execute(db);
  },
};
