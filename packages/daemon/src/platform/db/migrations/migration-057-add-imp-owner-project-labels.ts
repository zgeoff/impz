import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// SQLite cannot drop a column's UNIQUE, so `imps` is rebuilt by its documented steps, with the key
// pragma switched outside the rebuild's own transaction.
export const MIGRATION_057_ADD_IMP_OWNER_PROJECT_LABELS: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`PRAGMA foreign_keys = OFF`.execute(db);

    try {
      await db.transaction().execute(async (trx) => {
        await rebuildImps(trx);

        await sql`ALTER TABLE api_audit ADD COLUMN imp_id text`.execute(trx);
        await sql`ALTER TABLE api_audit ADD COLUMN imp_project text`.execute(trx);

        const violations = await sql`PRAGMA foreign_key_check`.execute(trx);

        if (violations.rows.length > 0) {
          throw new Error(
            `the owner migration left ${String(violations.rows.length)} foreign key violation(s)`,
          );
        }
      });
    } finally {
      await sql`PRAGMA foreign_keys = ON`.execute(db);
    }
  },
};

async function rebuildImps(trx: Kysely<NoTables>): Promise<void> {
  await sql`
    CREATE TABLE imps_rebuilt (
      "id" text primary key,
      "name" text not null,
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
      "guest_link" text,
      "image_name" text,
      "image_artifact_id" text,
      "owner_iss" text,
      "owner_sub" text,
      "project" text,
      "labels" text default '{}' not null
        check (json_valid("labels") and json_type("labels") = 'object')
    )
  `.execute(trx);

  await sql`
    INSERT INTO imps_rebuilt
      (id, name, image_id, state, vcpus, memory_mib, slot, ip, created_at, last_active_at,
       slept_at, hold_until, error, firecracker_version, http_port, egress_policy, disk_bytes,
       disk_grow_pending, egress_allow, cpu_limit, cpu_weight, wake_count, awake_ms, awake_since,
       identity_reset_pending, exposure, public_auth, public_user, public_hash, move_state,
       next_boot_cause, jail_uid, trust_pending, max_memory_mib, kind, backup, oops_boot_id,
       oops_hold, image_digest, last_request_at, vm_id, guest_link, image_name,
       image_artifact_id)
    SELECT
      id, name, image_id, state, vcpus, memory_mib, slot, ip, created_at, last_active_at,
      slept_at, hold_until, error, firecracker_version, http_port, egress_policy, disk_bytes,
      disk_grow_pending, egress_allow, cpu_limit, cpu_weight, wake_count, awake_ms, awake_since,
      identity_reset_pending, exposure, public_auth, public_user, public_hash, move_state,
      next_boot_cause, jail_uid, trust_pending, max_memory_mib, kind, backup, oops_boot_id,
      oops_hold, image_digest, last_request_at, vm_id, guest_link, image_name,
      image_artifact_id
    FROM imps
  `.execute(trx);

  await sql`DROP TABLE imps`.execute(trx);
  await sql`ALTER TABLE imps_rebuilt RENAME TO imps`.execute(trx);
  await sql`CREATE UNIQUE INDEX "imps_jail_uid" on "imps" ("jail_uid")`.execute(trx);
  await sql`CREATE INDEX imps_image_artifact_id ON imps (image_artifact_id)`.execute(trx);
  await sql`CREATE INDEX imps_image_name ON imps (image_name)`.execute(trx);
  await sql`CREATE UNIQUE INDEX imps_project_name ON imps (ifnull(project, ''), name)`.execute(trx);
}
