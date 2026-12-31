import { sql } from 'kysely';
import type { Migration } from 'kysely/migration';
import * as z from 'zod';

const UNMAPPABLE_HOLD = sql`
  SELECT artifacts.id, hold.holder, hold.label,
    CASE
      WHEN artifacts.origin_imp_id IS NULL THEN 'names no imp that it was taken from'
      WHEN hold.holder <> 'imp:' || artifacts.origin_imp_id
        THEN 'was taken from the imp ' || artifacts.origin_imp_id
      ELSE 'has a label and no hold'
    END AS problem
  FROM file_holds hold JOIN artifacts ON artifacts.id = hold.artifact_id
  WHERE artifacts.kind = 'checkpoint' AND CASE
    WHEN hold.holder GLOB 'pin:*' THEN artifacts.origin_imp_id IS NULL
    WHEN hold.holder GLOB 'imp:*:disk' THEN hold.label IS NOT NULL
    WHEN hold.holder GLOB 'imp:*' THEN hold.holder IS NOT 'imp:' || artifacts.origin_imp_id
      OR (hold.label IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM file_holds plain
        WHERE plain.artifact_id = hold.artifact_id AND plain.holder = hold.holder
          AND plain.label IS NULL
      ))
    ELSE 0
  END
  ORDER BY artifacts.id, hold.holder, hold.label
  LIMIT 1
`;

// Gives each checkpoint one hold in the name of the checkpoints feature, with its label on it, and
// each pin of a checkpoint a hold and a row.
export const MIGRATION_096_GIVE_CHECKPOINTS_HOLDS: Migration = {
  async up(db) {
    const unmappable = await UNMAPPABLE_HOLD.execute(db);

    requireNoUnmappableHold(unmappable.rows);

    await sql`
      CREATE TABLE checkpoint_pins (
        caller TEXT NOT NULL,
        files_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
        imp_id TEXT NOT NULL,
        PRIMARY KEY (caller, files_id)
      )
    `.execute(db);

    await sql`CREATE INDEX checkpoint_pins_files_id ON checkpoint_pins (files_id)`.execute(db);

    await sql`
      INSERT INTO checkpoint_pins (caller, files_id, imp_id)
      SELECT substr(hold.holder, length('pin:') + 1), artifacts.id, artifacts.origin_imp_id
      FROM file_holds hold JOIN artifacts ON artifacts.id = hold.artifact_id
      WHERE artifacts.kind = 'checkpoint' AND hold.holder GLOB 'pin:*'
    `.execute(db);

    // a labelled checkpoint has two holds of its imp, and the one with the label stays
    await sql`
      DELETE FROM file_holds
      WHERE label IS NULL AND EXISTS (
        SELECT 1 FROM artifacts JOIN file_holds named ON named.artifact_id = artifacts.id
        WHERE artifacts.id = file_holds.artifact_id AND artifacts.kind = 'checkpoint'
          AND file_holds.holder = 'imp:' || artifacts.origin_imp_id
          AND named.holder = file_holds.holder AND named.label IS NOT NULL
      )
    `.execute(db);

    await sql`
      UPDATE file_holds
      SET holder = 'checkpoints:' || substr(holder, length('imp:') + 1), created_at = NULL
      WHERE EXISTS (
        SELECT 1 FROM artifacts
        WHERE artifacts.id = file_holds.artifact_id AND artifacts.kind = 'checkpoint'
          AND file_holds.holder = 'imp:' || artifacts.origin_imp_id
      )
    `.execute(db);

    await sql`
      UPDATE file_holds SET holder = 'checkpoints:' || holder
      WHERE holder GLOB 'pin:*' AND EXISTS (
        SELECT 1 FROM artifacts
        WHERE artifacts.id = file_holds.artifact_id AND artifacts.kind = 'checkpoint'
      )
    `.execute(db);
  },
};

const UnmappableHoldsSchema = z.array(
  z.object({
    id: z.string(),
    holder: z.string(),
    label: z.string().nullable(),
    problem: z.string(),
  }),
);

function requireNoUnmappableHold(rows: unknown): void {
  const [row] = UnmappableHoldsSchema.parse(rows);

  if (row !== undefined) {
    const hold = row.label === null ? row.holder : `${row.holder} with the label ${row.label}`;

    throw new Error(`the checkpoint ${row.id}, held by ${hold}, ${row.problem}`);
  }
}
