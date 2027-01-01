#!/bin/bash
# Put a copy of impd's database back on the imp host, on XFS or ZFS.
#
#   deploy/restore-db.sh <copy>
#
# <copy> is the path that `impz system copy-database` or deploy/upgrade.sh printed, a
# database that an earlier run saved, or any file on the host that such a copy
# was kept in. Everything that changed in the database since the copy is lost:
# imps' records and access.
#
# 1. Finds the data directory: /var/lib/imp on an XFS host. On a ZFS host that
#    directory is empty, since the container mounts the dataset itself, so the
#    dataset is mounted here too, in a temporary directory, until step 4.
# 2. Writes the copy beside the database. Until here imp-host runs on, so a
#    missing copy or dataset changes nothing.
# 3. Stops imp-host, which sleeps every awake imp. Saves the database it left
#    in a new directory, db/before-restore-<time>.<random>, then puts the copy
#    in its place by rename.
# 4. Starts imp-host again unless ownership is uncertain or the swap failed.
#
# It can run again after any failure, and with the same copy: it never changes
# the copy, and each run saves the database it replaces in its own directory.
#
# Env: IMP_HOST_ENV_FILE (default /etc/imp/imp-host.env) says which storage the
#      host has. IMP_HOST_DATA_DIR defaults to /var/lib/imp.
set -euo pipefail

here=${BASH_SOURCE[0]%/*}
[ "$here" != "${BASH_SOURCE[0]}" ] || here=.
# shellcheck source=deploy/lib/host-env.sh
. "$here/lib/host-env.sh"

container=imp-host
env_file=${IMP_HOST_ENV_FILE:-/etc/imp/imp-host.env}
data_dir=${IMP_HOST_DATA_DIR:-/var/lib/imp}

mounted=
staged=
work=
checking=
stopped=
# set while the database is not whole, when impd must not start on it
broken=
# set once the copy is in place: where the database it replaced is
placed=

die() {
  echo "restore-db: $1" >&2
  exit 1
}

# env_value NAME: what the env file's last NAME= line says
env_value() {
  trim_lines "$env_file" | sed -n "s/^$1=//p" | tail -n 1
}

# a mount left behind keeps no host down, so imp-host still starts
unmount_dataset() {
  exec 9<&-
  [ -n "$mounted" ] || return 0
  if umount "$mounted"; then
    rmdir "$mounted"
  else
    echo "restore-db: cannot unmount $mounted; run: umount $mounted" >&2
  fi
  mounted=
}

# Only the two private copies are visible to SQLite. Opening a WAL database
# can checkpoint committed pages or remove its sidecars, even on a refusal.
copy_digest() {
  local digest journal
  digest=$(sha256sum < "$1")
  if [ -f "$1-wal" ]; then
    journal=$(sha256sum < "$1-wal")
    digest=${digest%% *}-${journal%% *}
  fi
  echo "${digest%% *}"
}

run_sqlite() {
  local directory=$1 image
  shift
  if command -v sqlite3 > /dev/null; then
    (cd "$directory" && sqlite3 -batch -bail -init /dev/null "$@")
  else
    image=$(cat "$db/restore-image")
    [[ $image =~ ^[0-9a-f]{64}$ ]] || die "missing checker image ID"
    podman run --rm -i --network none --pull=never -v "$directory:/work" -w /work "$image" sqlite3 -batch -bail -init /dev/null "$@"
  fi
}

# Every supported copy shares impd 001–080 and durable 001–003. Compare their full names,
# including any extra name that sorts before the last one. Hex keeps each name on its own line.
# The restore tests build both histories from the daemon's migration registries.
check_migrations() {
  local history
  history=$(
    run_sqlite "$work" "$1" "
      SELECT hex(name) FROM kysely_migration
       WHERE name IS NULL OR name NOT IN (
         '081_retain_handovers','082_add_imp_disk_and_fault','083_add_imp_claim',
         '084_label_file_holds','085_add_artifact_arrivals','086_add_image_file_metadata',
         '087_add_session_storage','088_add_backup_and_watchdog_files',
         '089_add_guest_services','090_claim_image_builders','091_give_images_rows',
         '093_add_event_positions','094_add_broker_audit_owner_labels',
         '095_add_ended_sessions','096_give_checkpoints_holds',
         '097_add_egress_policies','098_add_owed_flushes',
         '099_move_exposure_to_its_own_table','100_move_prepared_sessions',
         '101_add_move_tickets','102_add_broker_trust',
         '103_drop_artifact_views','104_drop_unread_data')
       ORDER BY name;
      SELECT hex('-');
      SELECT hex(name) FROM kysely_migration_durable
       WHERE name IS NULL OR name <> 'durable_004_add_final_step'
       ORDER BY name;" | sha256sum
  ) || die "incomplete handover history"
  [ "${history%% *}" = eb037b7f60daca8ad220f5a2534487f2a83b5ee0a0912b10aa118b0afde2085d ] ||
    die "incomplete handover history"
}

prepare_088_copy() {
  local schema inserted
  schema=$(
    run_sqlite "$work" "$1" "
      WITH expected_triggers(name, sql) AS (VALUES
        ('backup_imp_added', 'CREATE TRIGGER backup_imp_added AFTER INSERT ON imps
          BEGIN
            INSERT INTO backup_disk_revisions (imp_id) VALUES (NEW.id);
          END'),
        ('backup_disk_changed', 'CREATE TRIGGER backup_disk_changed AFTER UPDATE OF disk_changed_at_ms ON imps
          BEGIN
            INSERT INTO backup_disk_revisions (imp_id) VALUES (NEW.id)
            ON CONFLICT (imp_id) DO UPDATE SET revision = excluded.revision;
          END')
      )
      SELECT CASE
        WHEN NOT EXISTS(SELECT 1 FROM kysely_migration WHERE name='088_add_backup_and_watchdog_files') THEN 'older'
        WHEN EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='backup_disk_revisions'
          AND instr(upper(sql), 'AUTOINCREMENT') > 0)
        AND (SELECT count(*) FROM pragma_table_info('backup_disk_revisions')
          WHERE (name='imp_id' AND upper(type)='TEXT' AND \"notnull\"=1)
             OR (name='revision' AND upper(type)='INTEGER' AND pk=1)) = 2
        AND EXISTS(SELECT 1 FROM pragma_foreign_key_list('backup_disk_revisions')
          WHERE \"table\"='imps' AND \"from\"='imp_id' AND \"to\"='id' AND on_delete='CASCADE')
        AND EXISTS(SELECT 1 FROM pragma_index_list('backup_disk_revisions') AS idx
          WHERE idx.\"unique\"=1 AND idx.partial=0
            AND (SELECT group_concat(name) FROM pragma_index_info(idx.name))='imp_id')
        AND (SELECT count(*) FROM pragma_table_info('backup_last_success')
          WHERE (name='id' AND upper(type)='INTEGER' AND pk=1)
             OR (name='snapshot_id' AND upper(type)='TEXT' AND \"notnull\"=1)
             OR (name='finished_at_ms' AND upper(type)='INTEGER' AND \"notnull\"=1)) = 3
        AND (SELECT count(*) FROM sqlite_schema AS actual JOIN expected_triggers AS expected USING (name)
          WHERE actual.type='trigger' AND actual.tbl_name='imps'
            AND lower(replace(replace(replace(replace(actual.sql, ' ', ''), char(9), ''), char(10), ''), char(13), '')) =
                lower(replace(replace(replace(replace(expected.sql, ' ', ''), char(9), ''), char(10), ''), char(13), ''))) = 2
        AND EXISTS(SELECT 1 FROM pragma_table_info('imps')
          WHERE name='disk_changed_at_ms' AND upper(type)='INTEGER' AND \"notnull\"=1)
        THEN '088' ELSE 'invalid' END;"
  ) || die "cannot check migration 088 schema in $1"
  [ "$schema" != older ] || return 0
  [ "$schema" = 088 ] || die "invalid 088 backup files schema in the copy"

  inserted=$(
    run_sqlite "$work" "$1" << 'SQL'
PRAGMA foreign_keys=ON;
BEGIN IMMEDIATE;
SAVEPOINT probe_kinds;
CREATE TEMP TABLE probe_artifacts AS
SELECT 'bk-' || lower(hex(randomblob(16))) AS id, 'backup' AS kind, '["disk"]' AS parts
UNION ALL
SELECT 'wd-' || lower(hex(randomblob(16))), 'watchdog', '["disk","mem","vmstate"]';
INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
SELECT id, kind, id, 'ready', parts, 1, 1, 1 FROM probe_artifacts;
SELECT count(*) FROM artifacts JOIN probe_artifacts USING (id, kind);
ROLLBACK TO probe_kinds;
RELEASE probe_kinds;
-- The live disks stay in place. Revisions from the saved database cannot prove their contents.
INSERT INTO backup_disk_revisions (imp_id) SELECT id FROM imps WHERE true
ON CONFLICT (imp_id) DO UPDATE SET revision = excluded.revision;
COMMIT;
SQL
  ) || die "invalid 088 backup files schema in the copy"
  [ "$inserted" = 2 ] || die "invalid 088 backup files schema in the copy"
}

check_guest_services() {
  local present result
  present=$(run_sqlite "$work" copy.sqlite "
    SELECT EXISTS(SELECT 1 FROM kysely_migration WHERE name='089_add_guest_services');")
  [ "$present" = 1 ] || return 0

  # SQLite keeps the CREATE TABLE text from the migration in every physical copy.
  result=$(
    run_sqlite "$work" copy.sqlite << 'SQL'
CREATE TEMP TABLE saved_services (
        imp_id TEXT NOT NULL PRIMARY KEY REFERENCES imps(id) ON DELETE CASCADE,
        run TEXT NOT NULL,
        services TEXT NOT NULL CHECK (json_valid(services) AND json_type(services) = 'array')
      );
CREATE TEMP TABLE unsettled_addresses (
        imp_id TEXT NOT NULL REFERENCES imps(id) ON DELETE CASCADE,
        service TEXT NOT NULL,
        attempt TEXT NOT NULL,
        former_port INTEGER CHECK (former_port BETWEEN 1 AND 65535),
        kind TEXT NOT NULL CHECK (kind IN ('add', 'remove')),
        may_have_sent INTEGER NOT NULL DEFAULT 0 CHECK (may_have_sent IN (0, 1)),
        PRIMARY KEY (imp_id, service)
      );
SELECT 'invalid ' || expected.name || ' schema in the copy'
  FROM temp.sqlite_schema AS expected
  LEFT JOIN main.sqlite_schema AS actual ON actual.name=expected.name AND actual.type='table'
  WHERE expected.type='table' AND expected.sql IS NOT actual.sql;
SQL
  ) || die "cannot verify guest services schema in the copy"
  [ -z "$result" ] || die "$result"

  result=$(
    run_sqlite "$work" copy.sqlite << 'SQL'
WITH listed(service) AS (
  SELECT CASE WHEN entry.type='object' THEN entry.value ELSE '{}' END
    FROM saved_services, json_each(
      CASE WHEN json_valid(services) THEN services ELSE '[]' END) AS entry
)
SELECT 'invalid saved_services rows in the copy'
WHERE EXISTS (SELECT 1 FROM saved_services
  WHERE CASE WHEN json_valid(services) THEN json_type(services) IS NOT 'array' ELSE 1 END)
OR EXISTS (SELECT 1 FROM listed WHERE
  -- SQLite reads the first occurrence of a key and JSON.parse reads the last.
  EXISTS (SELECT 1 FROM json_tree(service) WHERE typeof(key)='text'
    GROUP BY parent, key HAVING count(*) > 1)
  OR json_type(service, '$.name') IS NOT 'text'
  OR COALESCE(json_extract(service, '$.state'), '') NOT IN
    ('starting', 'running', 'backoff', 'stopped', 'exited')
  OR (json_type(service, '$.pid') IS NOT 'null'
    AND (json_type(service, '$.pid') IS NOT 'integer'
      OR json_extract(service, '$.pid') NOT BETWEEN 1 AND 9007199254740991))
  OR json_type(service, '$.restarts') IS NOT 'integer'
  OR json_extract(service, '$.restarts') NOT BETWEEN 0 AND 9007199254740991
  OR (json_type(service, '$.lastExit') IS NOT 'null'
    AND (json_type(service, '$.lastExit') IS NOT 'object'
      OR json_type(service, '$.lastExit.code') IS NOT 'integer'
      OR json_extract(service, '$.lastExit.code') NOT BETWEEN -9007199254740991 AND 9007199254740991
      OR COALESCE(json_type(service, '$.lastExit.signal'), '') NOT IN ('text', 'null')))
  OR json_type(service, '$.argv') IS NOT 'array'
  OR EXISTS (SELECT 1 FROM json_each(service, '$.argv') WHERE type IS NOT 'text')
  OR json_type(service, '$.envKeys') IS NOT 'array'
  OR EXISTS (SELECT 1 FROM json_each(service, '$.envKeys') WHERE type IS NOT 'text')
  OR COALESCE(json_type(service, '$.cwd'), '') NOT IN ('text', 'null')
  OR COALESCE(json_type(service, '$.user'), '') NOT IN ('text', 'null')
  OR COALESCE(json_extract(service, '$.restart'), '') NOT IN ('always', 'on-failure', 'never')
  OR COALESCE(json_extract(service, '$.source'), '') NOT IN ('image', 'api')
  OR COALESCE(json_type(service, '$.root'), '') NOT IN ('true', 'false')
  OR COALESCE(json_type(service, '$.isUnsettled'), 'true') IS NOT 'true'
);
SELECT 'invalid unsettled_addresses rows in the copy'
WHERE EXISTS (SELECT 1 FROM unsettled_addresses WHERE
  length(service) NOT BETWEEN 1 AND 63
  OR service NOT GLOB '[a-z0-9]*' OR service GLOB '*[^a-z0-9-]*'
  OR length(attempt)=0 OR typeof(former_port) NOT IN ('null', 'integer')
);
SQL
  ) || die "cannot verify guest services rows in the copy"
  [ -z "$result" ] || die "$result"
}

check_ownership() {
  local digest receipt began now host identity expected="" marker="" legacy=0 authentic=0 result formats current="" saved_moves=""
  digest=$(copy_digest "$staged")
  [ ! -f "$db/receipts/$digest" ] || authentic=1
  if [ ! -e "$staged-wal" ]; then
    receipt=$db/upgrade-${digest%% *}
    if [ -f "$receipt" ] && [ "$receipt.source" -ef "$db/imp.sqlite" ] && [ -f "$root/tailnet-names/host-id" ]; then
      read -r began identity expected < "$receipt"
      host=$(cat "$root/tailnet-names/host-id")
      now=$(date +%s)
      if [[ $expected =~ ^[0-9a-f]{32}$ && $identity == "$host" && $host =~ ^[0-9a-f]{32}$ && $began =~ ^[1-9][0-9]{0,9}$ ]] && ((began <= now && now - began < 604800)); then
        legacy=1
        marker=$expected
      fi
    fi
  fi
  check_migrations copy.sqlite
  check_migrations current.sqlite
  check_guest_services
  formats=$(
    run_sqlite "$work" copy.sqlite \
      "ATTACH 'current.sqlite' AS live;
       SELECT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE name='send_tickets'),
              EXISTS(SELECT 1 FROM live.sqlite_schema WHERE name='send_tickets');"
  )
  [[ $formats =~ ^[01]\|[01]$ ]] || die "unknown ticket format"
  if [[ $formats == 1* ]]; then
    saved_moves="UNION SELECT id, imp_id FROM main.send_tickets WHERE phase IN ('moved','removing','removed')"
  fi
  if [[ $formats == *1 ]]; then
    current="UNION SELECT id, imp_id FROM live.send_tickets WHERE phase IN ('moved','removing','removed')"
  fi
  result=$(
    run_sqlite "$work" copy.sqlite << SQL
ATTACH 'current.sqlite' AS live;
PRAGMA main.integrity_check;
PRAGMA live.integrity_check;
PRAGMA main.foreign_key_check;
PRAGMA live.foreign_key_check;
BEGIN;
CREATE TABLE IF NOT EXISTS live.upgrade_markers (digest text PRIMARY KEY, marker text NOT NULL);
CREATE TEMP TABLE provenance AS
  SELECT (SELECT count(*) FROM main.sqlite_schema
            WHERE name IN ('move_lineage','move_handovers','retain_handover','keep_handover','freeze_handover')) AS markers,
         EXISTS(SELECT 1 FROM main.kysely_migration WHERE name = '081_retain_handovers') AS migrated;
CREATE TABLE IF NOT EXISTS main.move_lineage (
  id integer PRIMARY KEY CHECK (id = 1), lineage text NOT NULL
);
CREATE TABLE IF NOT EXISTS main.move_handovers (
  ticket_id text NOT NULL PRIMARY KEY, imp_id text NOT NULL, at_ms integer NOT NULL
);
CREATE TRIGGER IF NOT EXISTS main.keep_handover BEFORE DELETE ON move_handovers
BEGIN SELECT RAISE(ABORT, 'cannot remove handover history'); END;
CREATE TRIGGER IF NOT EXISTS main.freeze_handover BEFORE UPDATE ON move_handovers
BEGIN SELECT RAISE(ABORT, 'cannot edit handover history'); END;
CREATE TRIGGER IF NOT EXISTS main.retain_handover AFTER INSERT ON move_send_outcomes
WHEN NEW.outcome = 'moved'
BEGIN
  INSERT INTO move_handovers VALUES (
    NEW.ticket_id, (SELECT imp_id FROM move_send_tickets WHERE id = NEW.ticket_id), NEW.at_ms
  );
END;
CREATE TEMP VIEW handed AS
  SELECT ticket_id, imp_id FROM live.move_handovers
  UNION SELECT ticket_id, imp_id FROM live.move_send_outcomes o
    JOIN live.move_send_tickets t ON t.id = o.ticket_id WHERE outcome = 'moved'
  $current;
CREATE TEMP VIEW recorded AS
  SELECT ticket_id, imp_id FROM main.move_handovers
  UNION SELECT ticket_id, imp_id FROM main.move_send_outcomes o
    JOIN main.move_send_tickets t ON t.id = o.ticket_id WHERE outcome = 'moved'
  $saved_moves;
SELECT 'restore-db: invalid image_file_metadata schema in the copy'
WHERE EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='086_add_image_file_metadata')
  AND NOT (
    EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='image_file_metadata')
    AND (SELECT group_concat(name || ' ' || pk) FROM (
        SELECT name, pk FROM pragma_table_info('image_file_metadata','main') ORDER BY name))
      IS CASE WHEN EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='091_give_images_rows')
        THEN 'arch 0,digest 0,files_id 1,last_used_at 0,received_digest 0,ref 0,source_imp_id 0'
        ELSE 'arch 0,files_id 1,ref 0' END
    AND EXISTS(SELECT 1 FROM pragma_foreign_key_list('image_file_metadata','main')
      WHERE "table"='artifacts' AND "from"='files_id' AND "to"='id' AND on_delete='CASCADE')
  );
SELECT 'restore-db: invalid image_names schema in the copy'
WHERE EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='091_give_images_rows')
  AND (SELECT group_concat(name || ' ' || pk) FROM (
      SELECT name, pk FROM pragma_table_info('image_names','main') ORDER BY name))
    IS NOT 'created_at 0,name 1,ref 0';
SELECT 'restore-db: invalid image_aliases schema in the copy'
WHERE EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='091_give_images_rows')
  AND NOT (
    (SELECT group_concat(name || ' ' || pk) FROM (
        SELECT name, pk FROM pragma_table_info('image_aliases','main') ORDER BY name))
      IS 'alias 1,name 0'
    AND EXISTS(SELECT 1 FROM pragma_foreign_key_list('image_aliases','main')
      WHERE "table"='image_names' AND "from"='name' AND "to"='name')
  );
SELECT 'restore-db: invalid saved_sessions schema in the copy'
WHERE EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='087_add_session_storage')
  AND NOT (
    EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='saved_sessions')
    AND (SELECT count(*)=3 AND count(CASE WHEN (name='imp_id' AND pk=1)
      OR (name IN ('run','sessions') AND pk=0) THEN 1 END)=3
      FROM pragma_table_info('saved_sessions','main'))
    AND EXISTS(SELECT 1 FROM pragma_foreign_key_list('saved_sessions','main')
      WHERE "table"='imps' AND "from"='imp_id' AND "to"='id' AND on_delete='CASCADE')
  );
SELECT 'restore-db: invalid session_log_folders schema in the copy'
WHERE EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='087_add_session_storage')
  AND NOT (
    EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='session_log_folders')
    AND (SELECT count(*)=3 AND count(CASE WHEN (name='imp_id' AND pk=1)
      OR (name IN ('folder','legacy') AND pk=0) THEN 1 END)=3
      FROM pragma_table_info('session_log_folders','main'))
    AND EXISTS(SELECT 1 FROM pragma_foreign_key_list('session_log_folders','main')
      WHERE "table"='imps' AND "from"='imp_id' AND "to"='id' AND on_delete='CASCADE')
    AND EXISTS(SELECT 1 FROM pragma_index_list('session_log_folders','main') AS indexes
      JOIN pragma_index_info(indexes.name,'main') AS columns
      WHERE indexes."unique"=1 AND indexes.partial=0
      GROUP BY indexes.name HAVING count(*)=1 AND max(columns.name)='folder')
  );
SELECT 'restore-db: imp ' || name || ' (' || id || ') was handed over after the copy' FROM main.imps
 WHERE id IN (SELECT imp_id FROM (SELECT * FROM handed EXCEPT SELECT * FROM recorded));
SELECT 'restore-db: incomplete handover history' FROM provenance
WHERE NOT (
  (SELECT count(*) FROM live.move_lineage) = 1
  AND EXISTS(SELECT 1 FROM live.move_lineage WHERE id = 1 AND length(lineage) = 32)
  AND (SELECT count(*) FROM live.sqlite_schema WHERE type='trigger'
       AND ((name='retain_handover' AND tbl_name='move_send_outcomes')
         OR (name IN ('keep_handover','freeze_handover') AND tbl_name='move_handovers'))) = 3
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='104_drop_unread_data')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='103_drop_artifact_views'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='104_drop_unread_data')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='103_drop_artifact_views'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='103_drop_artifact_views')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='102_add_broker_trust'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='103_drop_artifact_views')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='102_add_broker_trust'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='102_add_broker_trust')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='101_add_move_tickets'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='102_add_broker_trust')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='101_add_move_tickets'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='101_add_move_tickets')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='100_move_prepared_sessions'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='101_add_move_tickets')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='100_move_prepared_sessions'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='100_move_prepared_sessions')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='099_move_exposure_to_its_own_table'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='100_move_prepared_sessions')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='099_move_exposure_to_its_own_table'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='099_move_exposure_to_its_own_table')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='098_add_owed_flushes'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='099_move_exposure_to_its_own_table')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='098_add_owed_flushes'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='098_add_owed_flushes')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='097_add_egress_policies'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='098_add_owed_flushes')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='097_add_egress_policies'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='097_add_egress_policies')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='096_give_checkpoints_holds'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='097_add_egress_policies')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='096_give_checkpoints_holds'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='096_give_checkpoints_holds')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='095_add_ended_sessions'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='096_give_checkpoints_holds')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='095_add_ended_sessions'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='095_add_ended_sessions')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='094_add_broker_audit_owner_labels'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='095_add_ended_sessions')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='094_add_broker_audit_owner_labels'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='094_add_broker_audit_owner_labels')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='093_add_event_positions'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='094_add_broker_audit_owner_labels')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='093_add_event_positions'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='093_add_event_positions')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='091_give_images_rows'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='093_add_event_positions')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='091_give_images_rows'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='091_give_images_rows')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='090_claim_image_builders'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='091_give_images_rows')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='090_claim_image_builders'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='090_claim_image_builders')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='089_add_guest_services'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='090_claim_image_builders')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='089_add_guest_services'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='089_add_guest_services')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='088_add_backup_and_watchdog_files'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='089_add_guest_services')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='088_add_backup_and_watchdog_files'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='088_add_backup_and_watchdog_files')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='087_add_session_storage'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='088_add_backup_and_watchdog_files')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='087_add_session_storage'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='087_add_session_storage')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='086_add_image_file_metadata'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='087_add_session_storage')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='086_add_image_file_metadata'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='086_add_image_file_metadata')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='085_add_artifact_arrivals'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='086_add_image_file_metadata')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='085_add_artifact_arrivals'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='085_add_artifact_arrivals')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='084_label_file_holds'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='085_add_artifact_arrivals')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='084_label_file_holds'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='084_label_file_holds')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='083_add_imp_claim'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='084_label_file_holds')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='083_add_imp_claim'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='084_label_file_holds')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='084_label_file_holds'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='083_add_imp_claim')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='082_add_imp_disk_and_fault'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='083_add_imp_claim')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='082_add_imp_disk_and_fault'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='083_add_imp_claim')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='083_add_imp_claim'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='082_add_imp_disk_and_fault')
    OR EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='081_retain_handovers'))
  AND (NOT EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='082_add_imp_disk_and_fault')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='081_retain_handovers'))
  AND (NOT EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='082_add_imp_disk_and_fault')
    OR EXISTS(SELECT 1 FROM live.kysely_migration WHERE name='082_add_imp_disk_and_fault'))
  AND NOT EXISTS(SELECT 1 FROM handed GROUP BY ticket_id HAVING count(*) > 1)
  AND NOT EXISTS(SELECT 1 FROM recorded GROUP BY ticket_id HAVING count(*) > 1)
  AND NOT EXISTS(SELECT 1 FROM handed JOIN recorded USING(ticket_id) WHERE handed.imp_id <> recorded.imp_id)
  AND EXISTS(SELECT 1 FROM main.kysely_migration WHERE name='080_add_imp_service_ports')
  AND NOT EXISTS (SELECT name,timestamp FROM main.kysely_migration WHERE name <= '080_add_imp_service_ports'
                   EXCEPT SELECT name,timestamp FROM live.kysely_migration)
  AND (($legacy = 1 AND EXISTS(SELECT 1 FROM live.upgrade_markers WHERE digest='$digest' AND marker='$marker'))
       OR ($authentic = 1 AND markers = 5))
  AND ((markers = 0 AND migrated = 0 AND $legacy = 1)
       OR (markers = 5 AND (SELECT count(*) FROM main.move_lineage) = 1
           AND EXISTS (SELECT 1 FROM main.move_lineage JOIN live.move_lineage USING(id,lineage))))
  AND NOT EXISTS (SELECT 1 FROM live.move_send_tickets t LEFT JOIN live.move_send_outcomes o
    ON t.id=o.ticket_id WHERE t.phase IN ('accepted','committed') AND o.outcome IS NOT 'moved')
  AND NOT EXISTS (SELECT 1 FROM main.move_send_tickets t LEFT JOIN main.move_send_outcomes o
    ON t.id=o.ticket_id WHERE t.phase IN ('accepted','committed') AND o.outcome IS NOT 'moved')
  AND NOT EXISTS (SELECT 1 FROM main.imps i WHERE i.move_state='moved'
    AND NOT EXISTS(SELECT 1 FROM recorded r WHERE r.imp_id=i.id AND (i.move_ticket_id IS NULL OR r.ticket_id=i.move_ticket_id)))
  AND NOT EXISTS (SELECT 1 FROM live.imps i WHERE i.move_state='moved'
    AND NOT EXISTS(SELECT 1 FROM handed h WHERE h.imp_id=i.id AND (i.move_ticket_id IS NULL OR h.ticket_id=i.move_ticket_id)))
);
INSERT INTO main.move_lineage SELECT * FROM live.move_lineage WHERE NOT EXISTS (SELECT 1 FROM main.move_lineage);
INSERT INTO main.move_handovers SELECT ticket_id, imp_id, at_ms FROM live.move_handovers
 WHERE ticket_id NOT IN (SELECT ticket_id FROM main.move_handovers);
INSERT INTO main.move_handovers SELECT ticket_id, imp_id, 0 FROM handed
 WHERE ticket_id NOT IN (SELECT ticket_id FROM main.move_handovers);
COMMIT;
PRAGMA main.journal_mode=DELETE;
SQL
  )
  if [ "$result" != $'ok\nok\ndelete' ]; then
    echo "$result" >&2
    die "cannot verify handover history"
  fi
}

finish() {
  local status=$?
  trap - EXIT
  # the terminal may be gone: a message that cannot be printed, or another
  # signal, must not keep imp-host stopped
  trap '' HUP INT TERM PIPE
  set +e
  [ "$status" != 0 ] || exit 0
  [ -z "$work" ] || rm -rf "$work"
  unmount_dataset
  if [ -n "$checking" ]; then
    status=1
    echo "restore-db: ownership is uncertain. Keep $container stopped. Prevent every possible owner from starting these imps and reconcile ownership offline before starting one copy of each." >&2
  elif [ -n "$broken" ]; then
    echo "restore-db: failed; $container is stopped with the previous database, and the one before is saved in $broken. Fix the cause and run this again" >&2
  elif [ -n "$stopped" ]; then
    if [ -n "$placed" ]; then
      echo "restore-db: failed after it put $copy in place, starting $container on it; the database it replaced is in $placed" >&2
    else
      echo "restore-db: failed; the database is as it was, starting $container again" >&2
    fi
    systemctl start "$container" || echo "restore-db: $container did not start; see journalctl -u $container" >&2
  else
    echo "restore-db: failed; nothing changed" >&2
  fi
  exit "$status"
}

if [ $# != 1 ]; then
  echo "usage: restore-db.sh <copy>, such as $data_dir/db-copies/before-upgrade.sqlite" >&2
  exit 2
fi
copy=$1

trap finish EXIT
trap_signals() {
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
}
trap_signals

root=$data_dir
storage=$(env_value IMP_STORAGE_BACKEND)
case ${storage:-xfs} in
  xfs) ;;
  zfs)
    dataset=$(env_value IMP_ZFS_ROOT)
    [ -n "$dataset" ] || die "$env_file says IMP_STORAGE_BACKEND=zfs with no IMP_ZFS_ROOT"
    root=$(mktemp -d)
    mounted=$root
    if ! mount -t zfs "$dataset" "$root"; then
      mounted=
      rmdir "$root"
      die "cannot mount $dataset"
    fi
    ;;
  *) die "$env_file says IMP_STORAGE_BACKEND=$storage; want xfs or zfs" ;;
esac

# the path as impd names it, in the data directory it sees
source=$copy
case $copy in "$data_dir"/*) source=$root/${copy#"$data_dir"/} ;; esac
[ -f "$source" ] || die "no $copy on this host, whose storage is ${storage:-xfs}"
db=$root/db
[ ! "$source" -ef "$db/imp.sqlite" ] || die "choose a copy outside the active database"
[ -d "$db" ] || die "no $data_dir/db on this host, whose storage is ${storage:-xfs}"

exec 9< "$db"
flock -n 9 || die "another restore is in progress"
work=$(mktemp -d "$db/.restore.XXXXXX")
staged=$work/copy.sqlite
(
  umask 077
  cp "$source" "$staged"
  # a database that an earlier run saved may have changes only in its journal
  [ ! -f "$source-wal" ] || cp "$source-wal" "$staged-wal"
)
sync -f "$staged"

stopped=1
systemctl stop "$container"

checking=1
[ ! -e "$source-journal" ] && [ ! -e "$db/imp.sqlite-journal" ] || die "recover the pending SQLite journal first"
cp "$db/imp.sqlite" "$work/current.sqlite"
[ ! -e "$db/imp.sqlite-wal" ] || cp "$db/imp.sqlite-wal" "$work/current.sqlite-wal"
check_ownership
prepare_088_copy copy.sqlite
[ ! -e "$staged-wal" ] || die "cannot checkpoint the copy"
sync -f "$staged"
checking=

saved=$(mktemp -d "$db/before-restore-$(date +%Y%m%d-%H%M%S).XXXXXX")
for file in imp.sqlite imp.sqlite-wal imp.sqlite-shm; do
  [ ! -e "$db/$file" ] || cp -p "$db/$file" "$saved/"
done
(umask 077 && mkdir -p "$db/receipts")
key=$(copy_digest "$saved/imp.sqlite")
touch "$db/receipts/$key"
sync -f "$saved"
shown=$data_dir/db/${saved##*/}

# Checkpoint in place with full sync before the atomic rename. A kill
# anywhere leaves a complete old database or the complete replacement.
checking=1
checkpoint=$(run_sqlite "$db" imp.sqlite 'PRAGMA synchronous=FULL; PRAGMA wal_checkpoint(TRUNCATE);')
[[ $checkpoint == "0|0|0" || $checkpoint == "0|-1|-1" ]] || die "cannot checkpoint the database"
[ ! -s "$db/imp.sqlite-wal" ] || die "the database still has a journal"
sync -f "$db/imp.sqlite"
trap '' HUP INT TERM
broken=$shown
checking=
rm -f "$db/imp.sqlite-wal" "$db/imp.sqlite-shm"
sync -f "$db/imp.sqlite"
mv -f "$staged" "$db/imp.sqlite"
broken=
staged=
placed=$shown
for anchor in "$db"/upgrade-*.source; do
  [ ! -e "$anchor" ] || rm -f "$anchor"
done
rm -rf "$work"
work=
trap_signals
sync -f "$db"

unmount_dataset
if ! systemctl start "$container"; then
  trap - EXIT
  die "put $copy back, but $container did not start; see journalctl -u $container. The database it replaced is in $shown"
fi
echo "restore-db: put $copy back and started $container; the database it replaced is in $shown"
