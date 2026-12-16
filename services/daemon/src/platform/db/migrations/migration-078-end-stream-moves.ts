import { formatImpRef } from '@impz/api';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import * as z from 'zod';
import { getImpdLogger } from '../../process/get-impd-logger';
import type { NoTables } from './no-tables';

const StreamSendRowsSchema = z.array(
  z.object({
    imp_id: z.string(),
    name: z.string().nullable(),
    project: z.string().nullable(),
    step: z.string(),
  }),
);

const StreamTicketRowsSchema = z.array(
  z.object({ id: z.string(), name: z.string(), move_state: z.string().nullable() }),
);

// impd moves an imp over a set alone, so a move on the old stream ends at the upgrade. The sender
// keeps its imp as the move found it, a stopped imp stays stopped, and the receiver drops the
// stream's ticket: its next start removes the staged imp that no ticket holds any more.
export const MIGRATION_078_END_STREAM_MOVES: Migration = {
  async up(db: Kysely<NoTables>) {
    const logger = getImpdLogger('move');

    const sends = await sql`
      SELECT s.imp_id, i.name, i.project, s.step
      FROM move_sends s LEFT JOIN imps i ON i.id = s.imp_id
    `.execute(db);

    for (const send of StreamSendRowsSchema.parse(sends.rows)) {
      const name =
        send.name === null ? send.imp_id : formatImpRef({ project: send.project, name: send.name });

      // After its commit went out, the receiver may have kept the imp too, so a `moved` mark
      // refuses a start of this copy until the operator checks the target and aborts the move.
      if (send.step === 'sent') {
        await sql`
          UPDATE imps SET move_state = 'moved', move_ticket_id = NULL WHERE id = ${send.imp_id}
        `.execute(db);

        logger
          .with({ imp: name })
          .warning(
            'the upgrade ended its move after the commit went out, and the target may hold it too: run impz move {name} <host> --abort here, then impz rm {name} here if the target holds it',
            { name },
          );
      } else {
        await sql`
          UPDATE imps SET move_state = NULL, move_ticket_id = NULL WHERE id = ${send.imp_id}
        `.execute(db);

        logger.with({ imp: name }).info('the upgrade ended its move, and it stays here');
      }
    }

    await sql`DELETE FROM move_sends`.execute(db);

    const tickets = await sql`
      SELECT t.id, t.name, i.move_state
      FROM move_tickets t
      LEFT JOIN imps i ON i.id = t.imp_id OR i.move_ticket_id = t.id
      WHERE t.kind = 'stream'
    `.execute(db);

    for (const ticket of StreamTicketRowsSchema.parse(tickets.rows)) {
      if (ticket.move_state === 'receiving') {
        logger
          .with({ imp: ticket.name })
          .info('the upgrade ended the move {ticket} it was receiving, and removes it at start', {
            ticket: ticket.id,
          });
      } else {
        logger.with({ imp: ticket.name }).info('the upgrade dropped the move ticket {ticket}', {
          ticket: ticket.id,
        });
      }
    }

    await sql`
      UPDATE imps SET move_ticket_id = NULL
      WHERE move_state IS NULL
        AND move_ticket_id IN (SELECT id FROM move_tickets WHERE kind = 'stream')
    `.execute(db);

    await sql`DELETE FROM move_tickets WHERE kind = 'stream'`.execute(db);
  },
};
