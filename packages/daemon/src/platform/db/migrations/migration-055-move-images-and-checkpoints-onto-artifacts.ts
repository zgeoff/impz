import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// The old tables stay, unread, for one release. The key from `imps.image_id` to `images` would fail
// the insert of an imp made from a new artifact, so `imps` is rebuilt without it by SQLite's
// documented steps, with the key pragma switched outside the rebuild's own transaction.
export const MIGRATION_055_MOVE_IMAGES_AND_CHECKPOINTS_ONTO_ARTIFACTS: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`PRAGMA foreign_keys = OFF`.execute(db);

    try {
      await db.transaction().execute(async (trx) => {
        await sql`ALTER TABLE artifact_tags ADD COLUMN alias_of text`.execute(trx);
        await sql`ALTER TABLE artifact_tags ADD COLUMN ref text`.execute(trx);
        await sql`ALTER TABLE artifact_tags ADD COLUMN created_at integer`.execute(trx);

        await moveImages(trx);
        await moveCheckpoints(trx);
        await rebuildImps(trx);
        await holdImageOfImps(trx);

        const violations = await sql`PRAGMA foreign_key_check`.execute(trx);

        if (violations.rows.length > 0) {
          throw new Error(
            `the artifact migration left ${String(violations.rows.length)} foreign key violation(s)`,
          );
        }
      });
    } finally {
      await sql`PRAGMA foreign_keys = ON`.execute(db);
    }
  },
};

// A name that shares a digest with another is a tag of one artifact, whose id is the oldest row's.
// A template is its own artifact.
async function moveImages(trx: Kysely<NoTables>): Promise<void> {
  await sql`
    CREATE TEMP TABLE migrated_images AS
    SELECT i.id AS image_id,
      CASE WHEN i.source = 'imp' THEN i.id ELSE (
        SELECT o.id FROM images o
        WHERE o.digest = i.digest AND o.source <> 'imp'
        ORDER BY o.created_at, o.id LIMIT 1
      ) END AS artifact_id
    FROM images i
  `.execute(trx);

  await sql`
    INSERT INTO artifacts
      (id, kind, origin_imp_id, parent_id, storage_key, digest, seal_error, source_digest, state,
       parts, meta, size_bytes, created_at, last_used_at, seal_failures, seal_retry_at,
       seal_deferred)
    SELECT i.id,
      CASE WHEN i.source = 'imp' THEN 'template' ELSE 'image' END,
      i.source_imp, NULL, i.digest, NULL, NULL, i.digest, 'ready', '["disk"]',
      json_object('ref', i.ref, 'source', i.source, 'arch', i.arch),
      (SELECT MAX(g.size_bytes) FROM images g WHERE g.digest = i.digest),
      i.created_at,
      (SELECT MAX(g.last_used_at) FROM images g WHERE g.digest = i.digest),
      0, NULL, 1
    FROM images i
    JOIN migrated_images m ON m.image_id = i.id AND m.artifact_id = i.id
  `.execute(trx);

  await sql`
    UPDATE artifacts SET meta = json_set(meta, '$.receivedDigest', (
      SELECT g.received_digest FROM images g
      WHERE g.digest = artifacts.storage_key AND g.received_digest IS NOT NULL
      ORDER BY g.created_at, g.id LIMIT 1
    ))
    WHERE kind IN ('image', 'template') AND EXISTS (
      SELECT 1 FROM images g
      WHERE g.digest = artifacts.storage_key AND g.received_digest IS NOT NULL
    )
  `.execute(trx);

  await sql`
    INSERT INTO artifact_tags (scope, name, artifact_id, alias_of, ref, created_at)
    SELECT 'images', i.name, m.artifact_id, NULL, i.ref, i.created_at
    FROM images i JOIN migrated_images m ON m.image_id = i.id
  `.execute(trx);

  await sql`
    INSERT INTO artifact_tags (scope, name, artifact_id, alias_of, ref, created_at)
    SELECT 'images', a.name, m.artifact_id, i.name, NULL, NULL
    FROM image_aliases a
    JOIN images i ON i.id = a.image_id
    JOIN migrated_images m ON m.image_id = i.id
  `.execute(trx);

  await sql`
    INSERT OR IGNORE INTO artifact_holders (artifact_id, holder)
    SELECT m.artifact_id, 'pin:migrated'
    FROM images i JOIN migrated_images m ON m.image_id = i.id
    WHERE i.pinned = 1
  `.execute(trx);

  // A removal waits while imps still use its digest, so it is a ready artifact that those imps hold,
  // and retention removes it after the last one goes. With no imp it is removing.
  await sql`
    INSERT INTO artifacts
      (id, kind, origin_imp_id, parent_id, storage_key, digest, seal_error, source_digest, state,
       parts, meta, size_bytes, created_at, last_used_at, seal_failures, seal_retry_at,
       seal_deferred)
    SELECT
      CASE WHEN r.digest LIKE 'imp-%' THEN 'tpl-' ELSE 'img-' END || lower(hex(randomblob(16))),
      CASE WHEN r.digest LIKE 'imp-%' THEN 'template' ELSE 'image' END,
      NULL, NULL, r.digest, NULL, NULL, r.digest,
      CASE WHEN EXISTS (SELECT 1 FROM imps p WHERE p.image_digest = r.digest)
        THEN 'ready' ELSE 'removing' END,
      '["disk"]', NULL, 0, r.created_at, r.created_at, 0, NULL, 1
    FROM image_removals r
    WHERE NOT EXISTS (SELECT 1 FROM images i WHERE i.digest = r.digest)
  `.execute(trx);
}

async function moveCheckpoints(trx: Kysely<NoTables>): Promise<void> {
  await sql`
    INSERT INTO artifacts
      (id, kind, origin_imp_id, parent_id, storage_key, digest, seal_error, source_digest, state,
       parts, meta, size_bytes, created_at, last_used_at, seal_failures, seal_retry_at,
       seal_deferred)
    SELECT c.id, 'checkpoint', c.imp_id, NULL, c.imp_id || '/' || c.id, NULL, NULL, NULL, 'ready',
      '["disk"]', json_object('diskBytes', c.disk_bytes), COALESCE(c.size_bytes, 0), c.created_at,
      c.created_at, 0, NULL, 1
    FROM checkpoints c
  `.execute(trx);

  await sql`
    INSERT INTO artifact_holders (artifact_id, holder)
    SELECT c.id, 'imp:' || c.imp_id FROM checkpoints c
  `.execute(trx);

  await sql`
    INSERT INTO artifact_tags (scope, name, artifact_id, alias_of, ref, created_at)
    SELECT 'imp:' || c.imp_id, c.label, c.id, NULL, NULL, NULL
    FROM checkpoints c WHERE c.label IS NOT NULL
  `.execute(trx);
}

async function rebuildImps(trx: Kysely<NoTables>): Promise<void> {
  await sql`
    CREATE TABLE imps_rebuilt (
      "id" text primary key,
      "name" text not null unique,
      "image_id" text,
      "state" text not null,
      "vcpus" integer not null,
      "memory_mib" integer not null,
      "slot" integer not null unique,
      "ip" text not null unique,
      "created_at" integer not null,
      "last_active_at" integer not null,
      "slept_at" integer,
      "hold_until" integer,
      "error" text,
      "firecracker_version" text,
      "http_port" integer default 8080 not null,
      "egress_policy" text default 'open' not null,
      "disk_bytes" integer default 34359738368 not null,
      "disk_grow_pending" integer default 0 not null,
      "egress_allow" text default '[]' not null,
      "cpu_limit" real,
      "cpu_weight" integer default 100 not null,
      "wake_count" integer default 0 not null,
      "awake_ms" integer default 0 not null,
      "awake_since" integer,
      "identity_reset_pending" integer default 0 not null,
      "exposure" text default 'tailnet' not null,
      "public_auth" text,
      "public_user" text,
      "public_hash" text,
      "move_state" text,
      "next_boot_cause" text,
      "jail_uid" integer,
      "trust_pending" integer default 0 not null,
      "max_memory_mib" integer,
      "kind" text default 'user' not null,
      "backup" integer default 1 not null,
      "oops_boot_id" text,
      "oops_hold" integer default 0 not null,
      "image_digest" text default '' not null,
      "last_request_at" integer,
      "vm_id" text,
      "spent_memory_at" integer,
      "guest_link" text
    )
  `.execute(trx);

  await sql`
    INSERT INTO imps_rebuilt
      (id, name, image_id, state, vcpus, memory_mib, slot, ip, created_at, last_active_at,
       slept_at, hold_until, error, firecracker_version, http_port, egress_policy, disk_bytes,
       disk_grow_pending, egress_allow, cpu_limit, cpu_weight, wake_count, awake_ms, awake_since,
       identity_reset_pending, exposure, public_auth, public_user, public_hash, move_state,
       next_boot_cause, jail_uid, trust_pending, max_memory_mib, kind, backup, oops_boot_id,
       oops_hold, image_digest, last_request_at, vm_id, spent_memory_at, guest_link)
    SELECT
      id, name, image_id, state, vcpus, memory_mib, slot, ip, created_at, last_active_at,
      slept_at, hold_until, error, firecracker_version, http_port, egress_policy, disk_bytes,
      disk_grow_pending, egress_allow, cpu_limit, cpu_weight, wake_count, awake_ms, awake_since,
      identity_reset_pending, exposure, public_auth, public_user, public_hash, move_state,
      next_boot_cause, jail_uid, trust_pending, max_memory_mib, kind, backup, oops_boot_id,
      oops_hold, image_digest, last_request_at, vm_id, spent_memory_at, guest_link
    FROM imps
  `.execute(trx);

  await sql`DROP TABLE imps`.execute(trx);
  await sql`ALTER TABLE imps_rebuilt RENAME TO imps`.execute(trx);
  await sql`CREATE UNIQUE INDEX "imps_jail_uid" on "imps" ("jail_uid")`.execute(trx);

  // `image_name` is the name the imp was made from: a re-add keeps it, and an artifact that has lost
  // its name tag still shows it.
  await sql`ALTER TABLE imps ADD COLUMN image_name text`.execute(trx);
  await sql`ALTER TABLE imps ADD COLUMN image_artifact_id text`.execute(trx);

  await sql`
    UPDATE imps SET image_name = (SELECT i.name FROM images i WHERE i.id = imps.image_id)
  `.execute(trx);

  // the artifact whose files the imp's disk was cloned from, never through `image_id`, whose row
  // may have moved to a newer digest
  await sql`
    UPDATE imps SET image_artifact_id = (
      SELECT a.id FROM artifacts a
      WHERE a.storage_key = imps.image_digest AND a.kind IN ('image', 'template')
    )
  `.execute(trx);

  // an imp with an empty or unknown clone digest still has the image row it was made from, which
  // the move and the presenter read through `image_id` before
  await sql`
    UPDATE imps SET image_artifact_id = (
      SELECT m.artifact_id FROM migrated_images m WHERE m.image_id = imps.image_id
    )
    WHERE image_artifact_id IS NULL
  `.execute(trx);

  await sql`CREATE INDEX imps_image_artifact_id ON imps (image_artifact_id)`.execute(trx);
  await sql`CREATE INDEX imps_image_name ON imps (image_name)`.execute(trx);
}

async function holdImageOfImps(trx: Kysely<NoTables>): Promise<void> {
  await sql`
    INSERT OR IGNORE INTO artifact_holders (artifact_id, holder)
    SELECT p.image_artifact_id, 'imp:' || p.id FROM imps p WHERE p.image_artifact_id IS NOT NULL
  `.execute(trx);

  await sql`DROP TABLE migrated_images`.execute(trx);
}
