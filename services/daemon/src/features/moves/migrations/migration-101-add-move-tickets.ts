import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import * as z from 'zod';

// The tables reference no imp, because a ticket stays when its imp goes.
export const MIGRATION_101_ADD_MOVE_TICKETS: Migration = {
  async up(db) {
    await requireNoOpenTicket(db);

    await sql`
      CREATE TABLE send_tickets (
        id TEXT NOT NULL PRIMARY KEY,
        imp_id TEXT NOT NULL,
        imp_name TEXT NOT NULL,
        imp_project TEXT,
        peer TEXT NOT NULL,
        sent_by TEXT,
        phase TEXT NOT NULL
          CHECK (phase IN ('preparing', 'offered', 'moved', 'removing', 'removed', 'aborted')),
        move_index TEXT,
        rights TEXT,
        why TEXT,
        left_behind TEXT NOT NULL DEFAULT '[]',
        created_at_ms INTEGER NOT NULL,
        changed_at_ms INTEGER NOT NULL,
        read_at_ms INTEGER
      )
    `.execute(db);

    await sql`CREATE INDEX send_tickets_imp_id ON send_tickets (imp_id)`.execute(db);

    await sql`
      CREATE TABLE receive_tickets (
        id TEXT NOT NULL PRIMARY KEY,
        imp_id TEXT NOT NULL,
        imp_name TEXT NOT NULL,
        imp_project TEXT,
        peer TEXT NOT NULL,
        phase TEXT NOT NULL
          CHECK (phase IN ('fetching', 'asking', 'here', 'done', 'dropping', 'dropped')),
        opened TEXT,
        why TEXT,
        left_behind TEXT NOT NULL DEFAULT '[]',
        created_at_ms INTEGER NOT NULL,
        changed_at_ms INTEGER NOT NULL
      )
    `.execute(db);

    await sql`CREATE INDEX receive_tickets_imp_id ON receive_tickets (imp_id)`.execute(db);

    await sql`
      INSERT INTO send_tickets (id, imp_id, imp_name, imp_project, peer, phase, created_at_ms,
        changed_at_ms)
      SELECT ticket.id, ticket.imp_id, ticket.imp_name, ticket.imp_project, ticket.peer_issuer,
        CASE ended.outcome WHEN 'moved' THEN 'removed' ELSE 'aborted' END,
        ticket.issued_at, coalesce(ticket.done_at, ended.at_ms)
      FROM move_send_tickets ticket JOIN move_send_outcomes ended ON ended.ticket_id = ticket.id
    `.execute(db);

    // a ticket that never got an imp has none to tell about, so it ends with its table
    await sql`
      INSERT INTO receive_tickets (id, imp_id, imp_name, imp_project, peer, phase, created_at_ms,
        changed_at_ms)
      SELECT id, imp_id, name, project, peer_issuer,
        CASE WHEN committed_at IS NULL THEN 'dropped' ELSE 'done' END,
        issued_at, coalesce(committed_at, stream_used_at, issued_at)
      FROM move_tickets WHERE imp_id IS NOT NULL
    `.execute(db);
  },
};

const ProblemsSchema = z.array(z.object({ problem: z.string() }));

async function requireNoOpenTicket(db: Kysely<unknown>): Promise<void> {
  const journal = await sql`
    SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'operations'
  `.execute(db);

  // a new database gets its journal after these migrations, and has no ticket yet
  if (journal.rows.length === 0) {
    return;
  }

  const open = await sql`
    SELECT 'ticket ' || ticket.id || ' still offers imp ' || ticket.imp_name || ' ('
      || ticket.imp_id || ') to another host' AS problem
    FROM move_send_tickets ticket
    WHERE NOT EXISTS (SELECT 1 FROM move_send_outcomes ended WHERE ended.ticket_id = ticket.id)
    UNION ALL
    SELECT 'imp ' || name || ' (' || id || ') is moving between hosts' FROM imps
    WHERE claim_feature = 'moves'
    UNION ALL
    SELECT 'ticket ' || ticket.id || ' brought imp ' || ticket.name || ' (' || ticket.imp_id
      || '), and the host that sent it has not heard yet'
    FROM move_tickets ticket
    WHERE ticket.committed_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM operations
      WHERE kind = 'move-receive' AND params ->> 'ticketId' = ticket.id
        AND operations.state IN ('queued', 'running')
    )
    ORDER BY problem
  `.execute(db);

  const problems = ProblemsSchema.parse(open.rows).map((row) => row.problem);

  if (problems.length > 0) {
    throw new Error(
      `cannot upgrade this host while a move is open. Start the release that ran here before, settle each of these, then upgrade: ${problems.join('; ')}`,
    );
  }
}
