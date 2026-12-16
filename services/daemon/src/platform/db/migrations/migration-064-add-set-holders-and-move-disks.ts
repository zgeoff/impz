import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import * as z from 'zod';
import type { NoTables } from './no-tables';

// SQLite cannot alter a CHECK, so `artifacts` and `artifact_holders` are rebuilt by its documented
// steps, with the key pragma off. The triggers on both come back at the next open.
export const MIGRATION_064_ADD_SET_HOLDERS_AND_MOVE_DISKS: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`PRAGMA foreign_keys = OFF`.execute(db);

    try {
      await db.transaction().execute(async (trx) => {
        await rebuildArtifacts(trx);
        await rebuildArtifactHolders(trx);

        const violations = await sql`PRAGMA foreign_key_check`.execute(trx);

        if (violations.rows.length > 0) {
          throw new Error(
            `the set holder migration left ${String(violations.rows.length)} foreign key violation(s)`,
          );
        }
      });
    } finally {
      await sql`PRAGMA foreign_keys = ON`.execute(db);
    }
  },
};

async function rebuildArtifacts(trx: Kysely<NoTables>): Promise<void> {
  await sql`
    CREATE TABLE artifacts_rebuilt (
      "id" text not null primary key,
      "kind" text not null
        check (kind IN ('image', 'template', 'checkpoint', 'sleep', 'boot-template', 'move-disk')),
      "origin_imp_id" text,
      "parent_id" text references "artifacts_rebuilt" ("id"),
      "storage_key" text not null unique,
      "digest" text,
      "seal_error" text,
      "source_digest" text,
      "state" text not null check (state IN ('ready', 'removing')),
      "parts" text not null check (json_valid(parts) AND json_type(parts) = 'array'),
      "meta" text check (meta IS NULL OR json_valid(meta)),
      "size_bytes" integer not null,
      "created_at" integer not null,
      "last_used_at" integer not null,
      "seal_failures" integer default 0 not null,
      "seal_retry_at" integer,
      "seal_deferred" integer default 0 not null check (seal_deferred IN (0, 1))
    )
  `.execute(trx);

  await sql`
    INSERT INTO artifacts_rebuilt
      (id, kind, origin_imp_id, parent_id, storage_key, digest, seal_error, source_digest, state,
       parts, meta, size_bytes, created_at, last_used_at, seal_failures, seal_retry_at,
       seal_deferred)
    SELECT
      id, kind, origin_imp_id, parent_id, storage_key, digest, seal_error, source_digest, state,
      parts, meta, size_bytes, created_at, last_used_at, seal_failures, seal_retry_at,
      seal_deferred
    FROM artifacts
  `.execute(trx);

  await sql`DROP TABLE artifacts`.execute(trx);
  await sql`ALTER TABLE artifacts_rebuilt RENAME TO artifacts`.execute(trx);
  await sql`CREATE INDEX "artifacts_origin_imp_id" on "artifacts" ("origin_imp_id")`.execute(trx);
  await sql`CREATE INDEX "artifacts_parent_id" on "artifacts" ("parent_id")`.execute(trx);
}

// GLOB reads text only up to its first NUL, so the NUL check reads the bytes
const HOLDER_CHECK = sql`
  (holder GLOB 'imp:?*' OR holder GLOB 'artifact:?*' OR holder GLOB 'pin:?*'
    OR holder GLOB 'operation:?*' OR holder GLOB 'set:?*')
  AND instr(CAST(holder AS BLOB), x'00') = 0
  AND holder NOT GLOB
    '*[' || char(1) || '-' || char(31) || char(127) || '-' || char(159) || ']*'
`;

const RefusedHolderRowsSchema = z.array(
  z.object({ artifact_id: z.string(), holder_hex: z.string() }),
);

// impd never wrote a holder that the new check refuses, so such a row comes from a hand-edited
// database, and the migration names it instead of changing or dropping it
async function rebuildArtifactHolders(trx: Kysely<NoTables>): Promise<void> {
  await sql`
    CREATE TABLE artifact_holders_rebuilt (
      "artifact_id" text not null references "artifacts" ("id"),
      "holder" text not null check (${HOLDER_CHECK}),
      constraint "artifact_holders_pk" primary key ("artifact_id", "holder")
    )
  `.execute(trx);

  const refused = await sql`
    SELECT artifact_id, hex(holder) AS holder_hex FROM artifact_holders
    WHERE NOT (${HOLDER_CHECK})
    ORDER BY artifact_id
    LIMIT 1
  `.execute(trx);

  const [row] = RefusedHolderRowsSchema.parse(refused.rows);

  if (row !== undefined) {
    const holder = Buffer.from(row.holder_hex, 'hex').toString('utf8');

    throw new Error(
      `artifact ${row.artifact_id} has the holder ${formatHolder(holder)}, which holds a control character or an unknown kind; remove or rename that row of artifact_holders, then start impd again`,
    );
  }

  await sql`
    INSERT INTO artifact_holders_rebuilt (artifact_id, holder)
    SELECT artifact_id, holder FROM artifact_holders
  `.execute(trx);

  await sql`DROP TABLE artifact_holders`.execute(trx);
  await sql`ALTER TABLE artifact_holders_rebuilt RENAME TO artifact_holders`.execute(trx);
  await sql`CREATE INDEX "artifact_holders_holder" on "artifact_holders" ("holder")`.execute(trx);
}

// the holder in quotes, with each control character written as a \u escape
function formatHolder(holder: string): string {
  const escaped = holder.replaceAll(
    /\p{Cc}/gu,
    (character) => `\\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`,
  );

  return `"${escaped}"`;
}
