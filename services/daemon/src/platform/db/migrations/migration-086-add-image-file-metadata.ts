import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import * as z from 'zod';
import type { NoTables } from './no-tables';

export const MIGRATION_086_ADD_IMAGE_FILE_METADATA: Migration = {
  async up(db: Kysely<NoTables>) {
    await requireMappableImageMetadata(db);

    await sql`
      CREATE TABLE image_file_metadata (
        files_id TEXT NOT NULL PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
        ref TEXT NOT NULL,
        arch TEXT NOT NULL CHECK (arch IN ('x86_64', 'arm64'))
      )
    `.execute(db);

    // A name can have its own ref. Preserve the ref that the artifact reader already uses.
    await sql`
      INSERT INTO image_file_metadata (files_id, ref, arch)
      SELECT id, json_extract(meta, '$.ref'), json_extract(meta, '$.arch')
      FROM artifacts
      WHERE kind = 'image' AND state = 'ready'
        AND json_extract(meta, '$.ref') <> ''
        AND json_extract(meta, '$.arch') IN ('x86_64', 'arm64')
    `.execute(db);
  },
};

async function requireMappableImageMetadata(db: Kysely<NoTables>): Promise<void> {
  const result = await sql`
    SELECT id
    FROM artifacts
    WHERE kind = 'image' AND state = 'ready' AND meta IS NOT NULL
      AND CASE
        WHEN NOT json_valid(meta) THEN 1
        WHEN json_type(meta) <> 'object' THEN 1
        WHEN json_type(meta, '$.ref') IS NOT NULL AND json_type(meta, '$.ref') <> 'text' THEN 1
        WHEN json_type(meta, '$.arch') IS NOT NULL
          AND NOT COALESCE(json_extract(meta, '$.arch') IN ('x86_64', 'arm64'), 0) THEN 1
        ELSE EXISTS (
          SELECT 1 FROM json_each(artifacts.meta)
          WHERE key IN ('ref', 'arch')
          GROUP BY key HAVING count(*) > 1
        )
      END
    ORDER BY id
    LIMIT 1
  `.execute(db);

  const [invalid] = result.rows;

  if (invalid !== undefined) {
    const artifact = z.object({ id: z.string() }).parse(invalid);

    throw new Error(
      `image artifact ${artifact.id} has invalid or ambiguous ref or architecture metadata`,
    );
  }
}
