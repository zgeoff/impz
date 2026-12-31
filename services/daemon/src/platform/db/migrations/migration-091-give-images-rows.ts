import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import * as z from 'zod';
import { readHostGuestArch } from '../../arch/read-host-guest-arch';
import type { NoTables } from './no-tables';

// Gives each image and template one row for what the images service knows of its files, each name a
// row beside its hold, and each alias a row that points at a name and holds nothing.
export const MIGRATION_091_GIVE_IMAGES_ROWS: Migration = {
  async up(db: Kysely<NoTables>) {
    await requireMappableNames(db);
    await rebuildFileMetadata(db);

    // unread since migration 055, and one of them has the name that the aliases take
    await sql`DROP TABLE image_aliases`.execute(db);
    await sql`DROP TABLE image_removals`.execute(db);
    await sql`DROP TABLE images`.execute(db);

    await sql`
      CREATE TABLE image_names (
        name TEXT NOT NULL PRIMARY KEY,
        ref TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `.execute(db);

    await sql`
      CREATE TABLE image_aliases (
        alias TEXT NOT NULL PRIMARY KEY,
        name TEXT NOT NULL REFERENCES image_names(name)
      )
    `.execute(db);

    await sql`CREATE INDEX image_aliases_name ON image_aliases (name)`.execute(db);

    await sql`
      INSERT INTO image_names (name, ref, created_at)
      SELECT hold.label, COALESCE(hold.ref, metadata.ref),
        COALESCE(hold.created_at, artifacts.created_at)
      FROM file_holds hold
      JOIN artifacts ON artifacts.id = hold.artifact_id
      JOIN image_file_metadata metadata ON metadata.files_id = hold.artifact_id
      WHERE hold.holder = 'images' AND hold.alias_of IS NULL
    `.execute(db);

    await sql`
      INSERT INTO image_aliases (alias, name)
      SELECT label, alias_of FROM file_holds WHERE holder = 'images' AND alias_of IS NOT NULL
    `.execute(db);

    await sql`DELETE FROM file_holds WHERE holder = 'images' AND alias_of IS NOT NULL`.execute(db);

    await sql`
      UPDATE file_holds SET ref = NULL, created_at = NULL WHERE holder = 'images'
    `.execute(db);
  },
};

async function requireMappableNames(db: Kysely<NoTables>): Promise<void> {
  const invalid = await sql`
    SELECT hold.label AS name,
      CASE
        WHEN hold.alias_of IS NOT NULL
          THEN 'points at ' || hold.alias_of || ', which is no name of its files'
        ELSE 'names files that are no image: ' || hold.artifact_id
      END AS problem
    FROM file_holds hold
    JOIN artifacts ON artifacts.id = hold.artifact_id
    WHERE hold.holder = 'images' AND hold.label IS NOT NULL AND CASE
      WHEN hold.alias_of IS NULL
        THEN artifacts.kind NOT IN ('image', 'template') OR artifacts.state <> 'ready'
      ELSE NOT EXISTS (
        SELECT 1 FROM file_holds target
        WHERE target.holder = 'images' AND target.label = hold.alias_of AND target.alias_of IS NULL
          AND target.artifact_id = hold.artifact_id
      )
    END
    ORDER BY hold.label LIMIT 1
  `.execute(db);

  const [row] = z.array(z.object({ name: z.string(), problem: z.string() })).parse(invalid.rows);

  if (row !== undefined) {
    throw new Error(`the image name ${row.name} ${row.problem}`);
  }
}

const FilesRowsSchema = z.array(
  z.object({
    id: z.string(),
    meta: z.string().nullable(),
    created_at: z.number(),
    last_used_at: z.number(),
    digest: z.string(),
    origin: z.string().nullable(),
    ref: z.string().nullable(),
    arch: z.enum(['x86_64', 'arm64']).nullable(),
  }),
);

async function rebuildFileMetadata(db: Kysely<NoTables>): Promise<void> {
  const stored = await sql`
    SELECT artifacts.id, artifacts.meta, artifacts.created_at, artifacts.last_used_at,
      COALESCE(artifacts.source_digest, artifacts.storage_key) AS digest,
      CASE WHEN artifacts.kind = 'template' THEN artifacts.origin_imp_id END AS origin,
      metadata.ref, metadata.arch
    FROM artifacts
    LEFT JOIN image_file_metadata metadata ON metadata.files_id = artifacts.id
    WHERE artifacts.kind IN ('image', 'template') AND artifacts.state = 'ready'
    ORDER BY artifacts.id
  `.execute(db);

  const files = FilesRowsSchema.parse(stored.rows).map((row) => ({ row, meta: parseMeta(row) }));

  await sql`DROP TABLE image_file_metadata`.execute(db);

  await sql`
    CREATE TABLE image_file_metadata (
      files_id TEXT NOT NULL PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
      ref TEXT NOT NULL,
      arch TEXT NOT NULL CHECK (arch IN ('x86_64', 'arm64')),
      digest TEXT NOT NULL,
      received_digest TEXT,
      source_imp_id TEXT,
      last_used_at INTEGER NOT NULL
    )
  `.execute(db);

  for (const file of files) {
    const row = file.row;
    const meta = file.meta;

    const sourceImpID = await readSourceID(db, row, meta);

    await sql`
      INSERT INTO image_file_metadata
        (files_id, ref, arch, digest, received_digest, source_imp_id, last_used_at)
      VALUES (${row.id}, ${row.ref ?? meta.ref ?? ''},
        ${row.arch ?? meta.arch ?? readHostGuestArch()}, ${row.digest},
        ${meta.receivedDigest ?? null}, ${sourceImpID}, ${row.last_used_at})
    `.execute(db);
  }
}

type FilesRow = z.infer<typeof FilesRowsSchema>[number];

const MetaSchema = z.object({
  ref: z.string().optional(),
  arch: z.enum(['x86_64', 'arm64']).optional(),
  receivedDigest: z.string().optional(),
  sourceImp: z.string().optional(),
  sourceImpID: z.string().optional(),
});

function parseMeta(row: Readonly<FilesRow>): z.infer<typeof MetaSchema> {
  if (row.meta === null) {
    return {};
  }

  const parsed = MetaSchema.safeParse(JSON.parse(row.meta));

  if (!parsed.success) {
    throw new Error(`image files ${row.id} have metadata that impd cannot read`);
  }

  return parsed.data;
}

// A template made before impd recorded its source's ID names the imp. The template was built from
// that imp's disk, so an imp that has the name and came later isn't its source.
async function readSourceID(
  db: Kysely<NoTables>,
  row: Readonly<FilesRow>,
  meta: Readonly<z.infer<typeof MetaSchema>>,
): Promise<string | null> {
  if (meta.sourceImpID !== undefined) {
    return meta.sourceImpID;
  }

  const name = meta.sourceImp ?? row.origin;

  const found = await sql`
    SELECT id FROM imps
    WHERE name = ${name} AND project IS NULL AND created_at < ${row.created_at}
  `.execute(db);

  const [source] = z.array(z.object({ id: z.string() })).parse(found.rows);

  return source?.id ?? null;
}
