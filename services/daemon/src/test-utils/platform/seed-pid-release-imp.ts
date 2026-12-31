import { sql } from 'kysely';
import type { QueryExecutorProvider } from 'kysely';

// Puts an imp's row back as a release that kept the VM's pid in the row wrote it: the pid column
// holds the pid, the VM ID is empty, and migration 050, which drops the column, has not run, nor
// has any migration after it.
export async function seedPidReleaseImp(
  db: QueryExecutorProvider,
  imp: Readonly<{ id: string; pid: number }>,
): Promise<void> {
  await sql`DROP TRIGGER IF EXISTS backup_imp_added`.execute(db);
  await sql`DROP TRIGGER IF EXISTS backup_disk_changed`.execute(db);
  await sql`DROP TABLE IF EXISTS broker_trust`.execute(db);
  await sql`ALTER TABLE imps ADD COLUMN trust_pending INTEGER NOT NULL DEFAULT 0`.execute(db);
  await sql`DROP TABLE IF EXISTS send_tickets`.execute(db);
  await sql`DROP TABLE IF EXISTS receive_tickets`.execute(db);
  await sql`ALTER TABLE prepared_sessions RENAME COLUMN at_ms TO at`.execute(db);
  await sql`ALTER TABLE prepared_sessions RENAME TO broker_sessions`.execute(db);
  await sql`DROP TABLE IF EXISTS owed_flushes`.execute(db);
  await sql`DROP TABLE IF EXISTS egress_policies`.execute(db);
  await sql`DROP TABLE IF EXISTS exposures`.execute(db);
  await sql`ALTER TABLE imps ADD COLUMN exposure TEXT NOT NULL DEFAULT 'tailnet'`.execute(db);
  await sql`ALTER TABLE imps ADD COLUMN public_auth TEXT`.execute(db);
  await sql`ALTER TABLE imps ADD COLUMN public_user TEXT`.execute(db);
  await sql`ALTER TABLE imps ADD COLUMN public_hash TEXT`.execute(db);
  await sql`DROP TABLE IF EXISTS checkpoint_pins`.execute(db);
  await sql`DROP TABLE IF EXISTS ended_sessions`.execute(db);
  await sql`DROP TABLE IF EXISTS event_positions`.execute(db);
  await sql`DROP TABLE IF EXISTS backup_disk_revisions`.execute(db);
  await sql`DROP TABLE IF EXISTS backup_last_success`.execute(db);
  await sql`DROP TABLE IF EXISTS saved_services`.execute(db);
  await sql`DROP TABLE IF EXISTS unsettled_addresses`.execute(db);
  await sql`DROP TABLE IF EXISTS saved_sessions`.execute(db);
  await sql`DROP TABLE IF EXISTS session_log_folders`.execute(db);
  await sql`DROP TABLE IF EXISTS imp_legacy_vms`.execute(db);
  await sql`ALTER TABLE imps DROP COLUMN claim_refusal`.execute(db);
  await sql`ALTER TABLE imps DROP COLUMN claim_feature`.execute(db);
  await sql`ALTER TABLE imps DROP COLUMN claim_key`.execute(db);
  await sql`ALTER TABLE imps DROP COLUMN claim_owner_may`.execute(db);
  await sql`ALTER TABLE imps DROP COLUMN claim_hidden`.execute(db);
  await sql`ALTER TABLE imps DROP COLUMN disk_changed_at_ms`.execute(db);
  await sql`ALTER TABLE imps DROP COLUMN host_fault_boot_id`.execute(db);
  await sql`ALTER TABLE imps ADD COLUMN pid INTEGER`.execute(db);
  await sql`UPDATE imps SET pid = ${imp.pid}, vm_id = NULL WHERE id = ${imp.id}`.execute(db);
  await sql`ALTER TABLE imps DROP COLUMN guest_link`.execute(db);
  await sql`ALTER TABLE imps DROP COLUMN move_ticket_id`.execute(db);
  await sql`ALTER TABLE api_audit DROP COLUMN imp_id`.execute(db);
  await sql`ALTER TABLE api_audit DROP COLUMN imp_project`.execute(db);
  await sql`ALTER TABLE broker_audit DROP COLUMN imp_project`.execute(db);
  await sql`ALTER TABLE broker_audit DROP COLUMN detail`.execute(db);
  await sql`ALTER TABLE broker_audit DROP COLUMN imp_owner_iss`.execute(db);
  await sql`ALTER TABLE broker_audit DROP COLUMN imp_owner_sub`.execute(db);
  await sql`ALTER TABLE broker_audit DROP COLUMN imp_labels`.execute(db);
  await sql`ALTER TABLE tokens DROP COLUMN grants`.execute(db);
  await sql`ALTER TABLE move_tickets DROP COLUMN peer_issuer`.execute(db);
  await sql`ALTER TABLE move_tickets DROP COLUMN disk_bytes`.execute(db);
  await sql`ALTER TABLE move_tickets DROP COLUMN set_secret`.execute(db);
  await sql`ALTER TABLE move_tickets DROP COLUMN kind`.execute(db);
  await sql`ALTER TABLE move_tickets DROP COLUMN project`.execute(db);
  await sql`ALTER TABLE move_tickets DROP COLUMN reissued_from`.execute(db);
  await sql`ALTER TABLE move_tickets DROP COLUMN warm`.execute(db);
  await sql`ALTER TABLE move_tickets DROP COLUMN format`.execute(db);
  await sql`ALTER TABLE move_tickets DROP COLUMN stream_bytes`.execute(db);
  await sql`ALTER TABLE move_tickets DROP COLUMN checkpoints`.execute(db);
  await sql`ALTER TABLE move_tickets DROP COLUMN checkpoint_bytes`.execute(db);
  await sql`ALTER TABLE move_tickets DROP COLUMN max_checkpoint_disk_bytes`.execute(db);
  await sql`ALTER TABLE move_sends DROP COLUMN peer_issuer`.execute(db);
  await sql`ALTER TABLE secrets DROP COLUMN github_app`.execute(db);
  await sql`ALTER TABLE grants DROP COLUMN scope`.execute(db);
  await sql`ALTER TABLE grants DROP COLUMN repo_pins`.execute(db);
  await sql`DROP TABLE IF EXISTS peer_nonces`.execute(db);
  await sql`DROP TABLE IF EXISTS trusted_issuers`.execute(db);
  await sql`DROP TABLE IF EXISTS slot_leases`.execute(db);
  await sql`DROP TABLE IF EXISTS move_send_reads`.execute(db);
  await sql`DROP TABLE IF EXISTS move_send_outcomes`.execute(db);
  await sql`DROP TABLE IF EXISTS move_send_tickets`.execute(db);
  await sql`DROP TABLE IF EXISTS set_indexes`.execute(db);
  await sql`DROP VIEW IF EXISTS artifact_holders`.execute(db);
  await sql`DROP VIEW IF EXISTS artifact_tags`.execute(db);
  await sql`DROP TABLE IF EXISTS image_aliases`.execute(db);
  await sql`DROP TABLE IF EXISTS image_names`.execute(db);
  await sql`DROP TABLE IF EXISTS image_file_metadata`.execute(db);

  await sql`CREATE TABLE images (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
    ref TEXT NOT NULL, digest TEXT NOT NULL, size_bytes INTEGER NOT NULL,
    created_at INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'oci', source_imp TEXT,
    last_used_at INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
    received_digest TEXT, arch TEXT NOT NULL DEFAULT 'x86_64')`.execute(db);

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    SELECT DISTINCT image_id, image_id, '', image_id, 0, 0 FROM imps
    WHERE image_id IS NOT NULL`.execute(db);

  await sql`CREATE TABLE image_removals (digest TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL)`.execute(db);

  await sql`CREATE TABLE image_aliases (name TEXT PRIMARY KEY,
    image_id TEXT NOT NULL REFERENCES images (id), updated_at INTEGER NOT NULL)`.execute(db);

  await sql`DROP TABLE IF EXISTS artifact_arrivals`.execute(db);
  await sql`DROP TABLE IF EXISTS file_holds`.execute(db);
  await sql`DROP TABLE IF EXISTS artifacts`.execute(db);
  await sql`DELETE FROM kysely_migration WHERE name >= '050_drop_imp_pid'`.execute(db);
}
