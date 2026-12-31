import { formatImpRef } from '@impz/api';
import { CompiledQuery, sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import * as z from 'zod';
import type { NoTables } from './no-tables';
import openMovesQuery from './open-moves.sql' with { type: 'text' };

const BuilderRowsSchema = z.array(
  z.object({ id: z.string(), name: z.string(), project: z.string().nullable() }),
);

// Refuses a host with an open move, whose imp may belong to either host, and gives each image
// builder the claim that its removal after a restart needs.
export const MIGRATION_090_CLAIM_IMAGE_BUILDERS: Migration = {
  async up(db: Kysely<NoTables>) {
    const open = await readOpenMoves(db);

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

const OpenMovesSchema = z.array(z.object({ problem: z.string() }));

async function readOpenMoves(db: Kysely<NoTables>): Promise<string[]> {
  const journal = await sql`
    SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'operations'
  `.execute(db);

  const hasJournal = journal.rows.length > 0;

  // A new database gets its journal after these migrations, and the query reads the journal.
  if (!hasJournal) {
    await sql`CREATE TEMP TABLE operations (id, kind, target_id, params, state)`.execute(db);
  }

  const moves = await db.executeQuery(CompiledQuery.raw(openMovesQuery));

  if (!hasJournal) {
    await sql`DROP TABLE temp.operations`.execute(db);
  }

  return OpenMovesSchema.parse(moves.rows).map((move) => move.problem);
}
