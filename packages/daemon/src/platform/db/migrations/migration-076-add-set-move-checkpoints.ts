import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// SQLite cannot alter a CHECK, so `artifacts` is rebuilt by its documented steps, with the key
// pragma off, to let a row have the kind `checkpoint-history`. A set ticket records the checkpoints
// that a move over a set carries: how many, the bytes of their deltas, and the longest disk of any.
export const MIGRATION_076_ADD_SET_MOVE_CHECKPOINTS: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`PRAGMA foreign_keys = OFF`.execute(db);

    try {
      await db.transaction().execute(async (trx) => {
        await addTicketCheckpoints(trx);
        await rebuildArtifacts(trx);

        const violations = await sql`PRAGMA foreign_key_check`.execute(trx);

        if (violations.rows.length > 0) {
          throw new Error(
            `the checkpoint history migration left ${String(violations.rows.length)} foreign key violation(s)`,
          );
        }
      });
    } finally {
      await sql`PRAGMA foreign_keys = ON`.execute(db);
    }
  },
};

async function addTicketCheckpoints(trx: Kysely<NoTables>): Promise<void> {
  await sql`
    ALTER TABLE move_tickets ADD COLUMN "checkpoints" integer NOT NULL DEFAULT 0
      check (checkpoints >= 0)
  `.execute(trx);

  await sql`
    ALTER TABLE move_tickets ADD COLUMN "checkpoint_bytes" integer NOT NULL DEFAULT 0
      check (checkpoint_bytes >= 0)
  `.execute(trx);

  await sql`
    ALTER TABLE move_tickets ADD COLUMN "max_checkpoint_disk_bytes" integer NOT NULL DEFAULT 0
      check (max_checkpoint_disk_bytes >= 0)
  `.execute(trx);
}

async function rebuildArtifacts(trx: Kysely<NoTables>): Promise<void> {
  await sql`
    CREATE TABLE artifacts_rebuilt (
      "id" text not null primary key,
      "kind" text not null
        check (kind IN ('image', 'template', 'checkpoint', 'sleep', 'boot-template', 'move-disk', 'system-drive',
          'checkpoint-history')),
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
      "seal_deferred" integer default 0 not null check (seal_deferred IN (0, 1)),
      "part_digests" text
        check (part_digests IS NULL OR (json_valid(part_digests) AND json_type(part_digests) = 'object'))
    )
  `.execute(trx);

  await sql`
    INSERT INTO artifacts_rebuilt
      (id, kind, origin_imp_id, parent_id, storage_key, digest, seal_error, source_digest, state,
       parts, meta, size_bytes, created_at, last_used_at, seal_failures, seal_retry_at,
       seal_deferred, part_digests)
    SELECT
      id, kind, origin_imp_id, parent_id, storage_key, digest, seal_error, source_digest, state,
      parts, meta, size_bytes, created_at, last_used_at, seal_failures, seal_retry_at,
      seal_deferred, part_digests
    FROM artifacts
  `.execute(trx);

  await sql`DROP TABLE artifacts`.execute(trx);
  await sql`ALTER TABLE artifacts_rebuilt RENAME TO artifacts`.execute(trx);
  await sql`CREATE INDEX "artifacts_origin_imp_id" on "artifacts" ("origin_imp_id")`.execute(trx);
  await sql`CREATE INDEX "artifacts_parent_id" on "artifacts" ("parent_id")`.execute(trx);
}
