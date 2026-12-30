import { formatImpRef } from '@impz/api';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import { match } from 'ts-pattern';
import * as z from 'zod';
import type { NoTables } from './no-tables';

const NamedImpSchema = z.object({
  id: z.string(),
  name: z.string(),
  project: z.string().nullable(),
});

const BuilderRowsSchema = z.array(NamedImpSchema);

// Refuses a host with an open move, whose imp may belong to either host, and gives each image
// builder the claim that its removal after a restart needs.
export const MIGRATION_090_CLAIM_IMAGE_BUILDERS: Migration = {
  async up(db: Kysely<NoTables>) {
    const moves = await readMoves(db);

    const open = collectOpenMoves(moves);

    if (open.length > 0) {
      throw new Error(
        `cannot upgrade this host while a move is open. Run impd v9.0.0-rc.16 on it again, settle each of these, then upgrade: ${open.join('; ')}`,
      );
    }

    const builders = await sql`
      SELECT id, name, project FROM imps WHERE kind = 'builder' AND claim_feature IS NULL
    `.execute(db);

    for (const builder of BuilderRowsSchema.parse(builders.rows)) {
      const refusal = {
        kind: 'refused',
        code: 'PRECONDITION_FAILED',
        message: `${formatImpRef(builder)} is an image builder that impd made for one build; only remove reaches it`,
      };

      await sql`
        UPDATE imps
        SET claim_feature = 'images', claim_key = ${`builder/${builder.id}`},
          claim_owner_may = 'run', claim_hidden = 1, claim_refusal = ${JSON.stringify(refusal)}
        WHERE id = ${builder.id}
      `.execute(db);
    }
  },
};

const MarkRowsSchema = z.array(
  NamedImpSchema.extend({
    move_state: z.string(),
    ticket_id: z.string().nullable(),
  }),
);

const TicketRowsSchema = z.array(
  z.object({ id: z.string(), imp_id: z.string().nullable(), name: z.string() }),
);

const StartRowsSchema = z.array(z.object({ id: z.string(), imp_id: z.string().nullable() }));

interface Moves {
  readonly marks: z.infer<typeof MarkRowsSchema>;
  readonly sends: z.infer<typeof TicketRowsSchema>;
  readonly receives: z.infer<typeof TicketRowsSchema>;
  readonly starts: z.infer<typeof StartRowsSchema>;
}

async function readMoves(db: Kysely<NoTables>): Promise<Moves> {
  const marks = await sql`
    SELECT i.id, i.name, i.project, i.move_state, (
      SELECT t.id FROM move_send_tickets t
      JOIN move_send_outcomes o ON o.ticket_id = t.id AND o.outcome = 'moved'
      WHERE t.imp_id = i.id AND t.done_at IS NULL
    ) AS ticket_id
    FROM imps i WHERE i.move_state IS NOT NULL ORDER BY i.id
  `.execute(db);

  const sends = await sql`
    SELECT t.id, t.imp_id, t.imp_name AS name FROM move_send_tickets t
    WHERE NOT EXISTS (SELECT 1 FROM move_send_outcomes o WHERE o.ticket_id = t.id)
    ORDER BY t.id
  `.execute(db);

  const journal = await sql`
    SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'operations'
  `.execute(db);

  const hasJournal = journal.rows.length > 0;

  // A failed receive can leave a ticket that nothing takes up again. Its params name the ticket,
  // because an ended operation loses its retry key after a day.
  const hasEnded = hasJournal
    ? sql`EXISTS (
        SELECT 1 FROM operations o
        WHERE o.kind = 'move-receive' AND o.params ->> 'ticketId' = t.id
          AND o.state NOT IN ('queued', 'running')
      )`
    : sql`0`;

  // an unread ticket is over at its deadline, and impd removes it up to a minute later
  const receives = await sql`
    SELECT t.id, t.imp_id, t.name FROM move_tickets t
    WHERE t.committed_at IS NULL AND NOT ${hasEnded}
      AND (t.stream_used_at IS NOT NULL OR t.stream_by >= unixepoch('subsec') * 1000)
    ORDER BY t.id
  `.execute(db);

  const starts = hasJournal
    ? await sql`
        SELECT id, target_id AS imp_id FROM operations
        WHERE kind = 'move-start' AND state IN ('queued', 'running') ORDER BY id
      `.execute(db)
    : { rows: [] };

  return {
    marks: MarkRowsSchema.parse(marks.rows),
    sends: TicketRowsSchema.parse(sends.rows),
    receives: TicketRowsSchema.parse(receives.rows),
    starts: StartRowsSchema.parse(starts.rows),
  };
}

// One line for each open move, which names its row and says how to settle it. An imp's mark, its
// ticket and its start are one move.
function collectOpenMoves(moves: Moves): string[] {
  const marked = new Set<string | null>(moves.marks.map((imp) => imp.id));
  const offered = new Set([...marked, ...moves.sends.map((ticket) => ticket.imp_id)]);

  return [
    ...moves.marks.map((imp) => formatMark(imp)),
    ...moves.sends
      .filter((ticket) => !marked.has(ticket.imp_id))
      .map(
        (ticket) =>
          `ticket ${ticket.id} still offers imp ${ticket.name} (${ticket.imp_id}) to another host: wait up to a day for the offer to end`,
      ),
    ...moves.receives
      .filter((ticket) => !marked.has(ticket.imp_id))
      .map(
        (ticket) =>
          `ticket ${ticket.id} waits for imp ${ticket.name} from another host: wait until it arrives or the ticket ends`,
      ),
    ...moves.starts
      .filter((start) => !offered.has(start.imp_id))
      .map(
        (start) =>
          `operation ${start.id} is starting to move imp ${start.imp_id}: wait until it ends`,
      ),
  ];
}

function formatMark(imp: z.infer<typeof MarkRowsSchema>[number]): string {
  const name = formatImpRef(imp);

  return match(imp)
    .with(
      { move_state: 'sending' },
      () =>
        `imp ${name} (${imp.id}) is moving to another host: wait until it has moved, or run impz move ${name} <host> --abort`,
    )
    .with(
      { move_state: 'receiving' },
      () =>
        `imp ${name} (${imp.id}) is arriving from another host: wait until it arrives or is removed`,
    )
    .with(
      { move_state: 'moved', ticket_id: null },
      () =>
        `imp ${name} (${imp.id}) is marked as moved and no ticket says where: look for it on your other hosts, run impz move ${name} <host> --abort, then impz remove ${name} if another host has it`,
    )
    .with(
      { move_state: 'moved' },
      () =>
        `imp ${name} (${imp.id}) has moved, and the other host has not confirmed it yet (ticket ${imp.ticket_id}): keep both hosts up until this copy is gone`,
    )
    .otherwise(
      () =>
        `imp ${name} (${imp.id}) has the move mark "${imp.move_state}", which impd never writes: restore a database copy from before the mark`,
    );
}
