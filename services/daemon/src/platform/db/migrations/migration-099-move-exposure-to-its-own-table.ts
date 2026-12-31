import { formatImpRef } from '@impz/api';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import * as z from 'zod';
import type { NoTables } from './no-tables';

const COLUMNS = ['exposure', 'public_auth', 'public_user', 'public_hash'] as const;

// Gives each public imp a row of its own, and leaves every other imp without one. An imp whose
// columns impd never wrote together could be private or public, so the start refuses it by name.
export const MIGRATION_099_MOVE_EXPOSURE_TO_ITS_OWN_TABLE: Migration = {
  async up(db: Kysely<NoTables>) {
    await requireKnownExposures(db);

    await sql`
      CREATE TABLE exposures (
        imp_id TEXT NOT NULL PRIMARY KEY REFERENCES imps(id) ON DELETE CASCADE,
        auth TEXT NOT NULL CHECK (auth IN ('none', 'token', 'basic')),
        user TEXT,
        hash TEXT,
        CHECK ((auth = 'basic') = (user IS NOT NULL)),
        CHECK ((auth = 'none') = (hash IS NULL))
      )
    `.execute(db);

    await sql`
      INSERT INTO exposures (imp_id, auth, user, hash)
      SELECT id, public_auth, public_user, public_hash FROM imps WHERE exposure = 'public'
    `.execute(db);

    for (const column of COLUMNS) {
      await db.schema.alterTable('imps').dropColumn(column).execute();
    }
  },
};

const UnknownRowsSchema = z.array(
  z.object({ id: z.string(), name: z.string(), project: z.string().nullable() }),
);

async function requireKnownExposures(db: Kysely<NoTables>): Promise<void> {
  const unknown = await sql`
    SELECT id, name, project FROM imps
    WHERE NOT (
      exposure = 'tailnet'
      OR exposure = 'public' AND (
        public_auth IS 'none' AND public_user IS NULL AND public_hash IS NULL
        OR public_auth IS 'token' AND public_user IS NULL AND public_hash IS NOT NULL
        OR public_auth IS 'basic' AND public_user IS NOT NULL AND public_hash IS NOT NULL
      )
    )
    ORDER BY id
  `.execute(db);

  const imps = UnknownRowsSchema.parse(unknown.rows).map(
    (imp) => `${formatImpRef(imp)} (${imp.id})`,
  );

  if (imps.length > 0) {
    throw new Error(
      `cannot tell whether these imps are public. Run the last impd on this host again, run impz unexpose for each of them, then upgrade: ${imps.join(', ')}`,
    );
  }
}
