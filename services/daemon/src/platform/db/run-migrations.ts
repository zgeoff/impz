import { durableMigrations } from '@impz/durable';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { Migrator } from 'kysely/migration';
import type { Migration, MigrationProvider, MigrationResultSet } from 'kysely/migration';
import * as z from 'zod';
import { MIGRATION_001_CREATE_INITIAL_SCHEMA } from './migrations/migration-001-create-initial-schema';
import { MIGRATION_002_ADD_IMP_HTTP_PORT } from './migrations/migration-002-add-imp-http-port';
import { MIGRATION_003_ADD_BROKER } from './migrations/migration-003-add-broker';
import { MIGRATION_004_ADD_API_AUDIT } from './migrations/migration-004-add-api-audit';
import { MIGRATION_005_ADD_DISK_SIZES } from './migrations/migration-005-add-disk-sizes';
import { MIGRATION_006_ADD_TOKENS } from './migrations/migration-006-add-tokens';
import { MIGRATION_007_ADD_EGRESS_ALLOW } from './migrations/migration-007-add-egress-allow';
import { MIGRATION_008_ADD_TOKEN_SSH_KEYS } from './migrations/migration-008-add-token-ssh-keys';
import { MIGRATION_009_ADD_IMP_CPU } from './migrations/migration-009-add-imp-cpu';
import { MIGRATION_010_ADD_IMAGE_SOURCE } from './migrations/migration-010-add-image-source';
import { MIGRATION_011_ADD_PUBLIC_EXPOSURE } from './migrations/migration-011-add-public-exposure';
import { MIGRATION_012_ADD_NETWORKS } from './migrations/migration-012-add-networks';
import { MIGRATION_013_ADD_IMP_LEASES } from './migrations/migration-013-add-imp-leases';
import { MIGRATION_014_ADD_MOVES } from './migrations/migration-014-add-moves';
import { MIGRATION_015_ADD_COLD_BOOTS } from './migrations/migration-015-add-cold-boots';
import { MIGRATION_016_ADD_IMP_JAIL_UID } from './migrations/migration-016-add-imp-jail-uid';
import { MIGRATION_017_ADD_MOVE_SLOTS } from './migrations/migration-017-add-move-slots';
import { MIGRATION_018_ADD_WARM_MOVES } from './migrations/migration-018-add-warm-moves';
import { MIGRATION_019_ADD_IMP_MAX_MEMORY } from './migrations/migration-019-add-imp-max-memory';
import { MIGRATION_020_ADD_GRANTABLE_SECRETS } from './migrations/migration-020-add-grantable-secrets';
import { MIGRATION_021_ADD_BROKER_SESSIONS } from './migrations/migration-021-add-broker-sessions';
import { MIGRATION_022_ADD_MCP_OAUTH } from './migrations/migration-022-add-mcp-oauth';
import { MIGRATION_023_ADD_SECRET_FILE_REMOVALS } from './migrations/migration-023-add-secret-file-removals';
import { MIGRATION_024_ADD_IMP_KIND } from './migrations/migration-024-add-imp-kind';
import { MIGRATION_025_ADD_API_AUDIT_DETAIL } from './migrations/migration-025-add-api-audit-detail';
import { MIGRATION_026_ADD_SECRET_OAUTH } from './migrations/migration-026-add-secret-oauth';
import { MIGRATION_027_ADD_IMP_BACKUP } from './migrations/migration-027-add-imp-backup';
import { MIGRATION_028_CASCADE_OAUTH_TOKENS } from './migrations/migration-028-cascade-oauth-tokens';
import { MIGRATION_029_ADD_TOKEN_IMAGE_REF_PREFIX } from './migrations/migration-029-add-token-image-ref-prefix';
import { MIGRATION_030_ADD_BROKER_AUDIT_REFUSALS } from './migrations/migration-030-add-broker-audit-refusals';
import { MIGRATION_031_ADD_GRANT_FILTER } from './migrations/migration-031-add-grant-filter';
import { MIGRATION_032_ADD_IMP_OOPS_BOOT_ID } from './migrations/migration-032-add-imp-oops-boot-id';
import { MIGRATION_033_ADD_IMP_OOPS_HOLD } from './migrations/migration-033-add-imp-oops-hold';
import { MIGRATION_034_ADD_BETTER_AUTH } from './migrations/migration-034-add-better-auth';
import { MIGRATION_035_DROP_OLD_OAUTH } from './migrations/migration-035-drop-old-oauth';
import { MIGRATION_036_KEEP_BROKER_AUDIT_OF_DESTROYED_IMPS } from './migrations/migration-036-keep-broker-audit-of-destroyed-imps';
import { MIGRATION_037_ADD_IMAGE_LAST_USED } from './migrations/migration-037-add-image-last-used';
import { MIGRATION_038_ADD_IMAGE_REMOVALS } from './migrations/migration-038-add-image-removals';
import { MIGRATION_039_ADD_IMAGE_PINS } from './migrations/migration-039-add-image-pins';
import { MIGRATION_040_ADD_IMAGE_RECEIVED_DIGESTS } from './migrations/migration-040-add-image-received-digests';
import { MIGRATION_041_ADD_MOVE_SEND_STEPS } from './migrations/migration-041-add-move-send-steps';
import { MIGRATION_042_ADD_SECRET_ENV } from './migrations/migration-042-add-secret-env';
import { MIGRATION_043_MERGE_SECRET_KINDS } from './migrations/migration-043-merge-secret-kinds';
import { MIGRATION_044_ADD_IMP_IMAGE_DIGESTS } from './migrations/migration-044-add-imp-image-digests';
import { MIGRATION_045_ADD_IMP_LAST_REQUEST } from './migrations/migration-045-add-imp-last-request';
import { MIGRATION_046_MOVE_GRANTS_TO_MCP_AUTH } from './migrations/migration-046-move-grants-to-mcp-auth';
import { MIGRATION_047_ADD_IMAGE_ALIASES } from './migrations/migration-047-add-image-aliases';
import { MIGRATION_048_ADD_IMAGE_ARCH } from './migrations/migration-048-add-image-arch';
import { MIGRATION_049_ADD_IMP_VM_ID } from './migrations/migration-049-add-imp-vm-id';
import { MIGRATION_050_DROP_IMP_PID } from './migrations/migration-050-drop-imp-pid';
import { MIGRATION_051_ADD_IMP_SPENT_MEMORY } from './migrations/migration-051-add-imp-spent-memory';
import { MIGRATION_052_ADD_SLOT_LEASES } from './migrations/migration-052-add-slot-leases';
import { MIGRATION_053_ADD_ARTIFACTS } from './migrations/migration-053-add-artifacts';
import { MIGRATION_054_ADD_ARTIFACT_SEAL_STATE } from './migrations/migration-054-add-artifact-seal-state';
import { MIGRATION_055_MOVE_IMAGES_AND_CHECKPOINTS_ONTO_ARTIFACTS } from './migrations/migration-055-move-images-and-checkpoints-onto-artifacts';
import { MIGRATION_056_DROP_IMP_SPENT_MEMORY } from './migrations/migration-056-drop-imp-spent-memory';
import { MIGRATION_057_ADD_IMP_OWNER_PROJECT_LABELS } from './migrations/migration-057-add-imp-owner-project-labels';
import { MIGRATION_058_ADD_BROKER_AUDIT_IMP_PROJECT } from './migrations/migration-058-add-broker-audit-imp-project';
import { MIGRATION_059_ADD_TOKEN_GRANTS } from './migrations/migration-059-add-token-grants';
import { MIGRATION_060_ADD_TRUSTED_ISSUERS } from './migrations/migration-060-add-trusted-issuers';
import { MIGRATION_061_ADD_SIGNED_MOVES } from './migrations/migration-061-add-signed-moves';
import { MIGRATION_062_ADD_SECRET_GITHUB_APP } from './migrations/migration-062-add-secret-github-app';
import { MIGRATION_063_ADD_IMP_MEMORY_FORK_PENDING } from './migrations/migration-063-add-imp-memory-fork-pending';
import { MIGRATION_064_ADD_SET_HOLDERS_AND_MOVE_DISKS } from './migrations/migration-064-add-set-holders-and-move-disks';
import { MIGRATION_065_ADD_SET_INDEXES_AND_PART_DIGESTS } from './migrations/migration-065-add-set-indexes-and-part-digests';
import { MIGRATION_066_ADD_MOVE_SEND_TICKETS } from './migrations/migration-066-add-move-send-tickets';
import { MIGRATION_067_ADD_HOST_URLS_AND_SET_TICKETS } from './migrations/migration-067-add-host-urls-and-set-tickets';
import { MIGRATION_068_ADD_SET_TICKET_DISK_BYTES } from './migrations/migration-068-add-set-ticket-disk-bytes';
import { MIGRATION_069_ADD_IMP_MOVE_TICKET } from './migrations/migration-069-add-imp-move-ticket';
import { MIGRATION_070_ADD_TICKET_REISSUED_FROM } from './migrations/migration-070-add-ticket-reissued-from';
import { MIGRATION_071_ADD_SYSTEM_DRIVE_ARTIFACTS } from './migrations/migration-071-add-system-drive-artifacts';
import { MIGRATION_072_ADD_SET_TICKET_WARM } from './migrations/migration-072-add-set-ticket-warm';
import { MIGRATION_073_ADD_BROKER_AUDIT_DETAIL } from './migrations/migration-073-add-broker-audit-detail';
import { MIGRATION_074_ADD_SET_TICKET_FORMAT } from './migrations/migration-074-add-set-ticket-format';
import { MIGRATION_075_ADD_GRANT_SCOPE } from './migrations/migration-075-add-grant-scope';
import { MIGRATION_076_ADD_SET_MOVE_CHECKPOINTS } from './migrations/migration-076-add-set-move-checkpoints';
import { MIGRATION_077_ADD_TRUSTED_HOST_GRANTS } from './migrations/migration-077-add-trusted-host-grants';
import { MIGRATION_078_END_STREAM_MOVES } from './migrations/migration-078-end-stream-moves';
import { MIGRATION_079_NAME_GITHUB_APP_OWNERS } from './migrations/migration-079-name-github-app-owners';
import { MIGRATION_080_ADD_IMP_SERVICE_PORTS } from './migrations/migration-080-add-imp-service-ports';
import { MIGRATION_081_RETAIN_HANDOVERS } from './migrations/migration-081-retain-handovers';
import { MIGRATION_082_ADD_IMP_DISK_AND_FAULT } from './migrations/migration-082-add-imp-disk-and-fault';
import { MIGRATION_083_ADD_IMP_CLAIM } from './migrations/migration-083-add-imp-claim';
import { MIGRATION_084_LABEL_FILE_HOLDS } from './migrations/migration-084-label-file-holds';
import { MIGRATION_085_ADD_ARTIFACT_ARRIVALS } from './migrations/migration-085-add-artifact-arrivals';
import { MIGRATION_086_ADD_IMAGE_FILE_METADATA } from './migrations/migration-086-add-image-file-metadata';

export const MIGRATIONS: Record<string, Migration> = {
  '001_create_initial_schema': MIGRATION_001_CREATE_INITIAL_SCHEMA,
  '002_add_imp_http_port': MIGRATION_002_ADD_IMP_HTTP_PORT,
  '003_add_broker': MIGRATION_003_ADD_BROKER,
  '004_add_api_audit': MIGRATION_004_ADD_API_AUDIT,
  '005_add_disk_sizes': MIGRATION_005_ADD_DISK_SIZES,
  '006_add_tokens': MIGRATION_006_ADD_TOKENS,
  '007_add_egress_allow': MIGRATION_007_ADD_EGRESS_ALLOW,
  '008_add_token_ssh_keys': MIGRATION_008_ADD_TOKEN_SSH_KEYS,
  '009_add_imp_cpu': MIGRATION_009_ADD_IMP_CPU,
  '010_add_image_source': MIGRATION_010_ADD_IMAGE_SOURCE,
  '011_add_public_exposure': MIGRATION_011_ADD_PUBLIC_EXPOSURE,
  '012_add_networks': MIGRATION_012_ADD_NETWORKS,
  '013_add_imp_leases': MIGRATION_013_ADD_IMP_LEASES,
  '014_add_moves': MIGRATION_014_ADD_MOVES,
  '015_add_cold_boots': MIGRATION_015_ADD_COLD_BOOTS,
  '016_add_imp_jail_uid': MIGRATION_016_ADD_IMP_JAIL_UID,
  '017_add_move_slots': MIGRATION_017_ADD_MOVE_SLOTS,
  '018_add_warm_moves': MIGRATION_018_ADD_WARM_MOVES,
  '019_add_imp_max_memory': MIGRATION_019_ADD_IMP_MAX_MEMORY,
  '020_add_grantable_secrets': MIGRATION_020_ADD_GRANTABLE_SECRETS,
  '021_add_broker_sessions': MIGRATION_021_ADD_BROKER_SESSIONS,
  '022_add_mcp_oauth': MIGRATION_022_ADD_MCP_OAUTH,
  '023_add_secret_file_removals': MIGRATION_023_ADD_SECRET_FILE_REMOVALS,
  '024_add_imp_kind': MIGRATION_024_ADD_IMP_KIND,
  '025_add_api_audit_detail': MIGRATION_025_ADD_API_AUDIT_DETAIL,
  '026_add_secret_oauth': MIGRATION_026_ADD_SECRET_OAUTH,
  '027_add_imp_backup': MIGRATION_027_ADD_IMP_BACKUP,
  '028_cascade_oauth_tokens': MIGRATION_028_CASCADE_OAUTH_TOKENS,
  '029_add_token_image_ref_prefix': MIGRATION_029_ADD_TOKEN_IMAGE_REF_PREFIX,
  '030_add_broker_audit_refusals': MIGRATION_030_ADD_BROKER_AUDIT_REFUSALS,
  '031_add_grant_filter': MIGRATION_031_ADD_GRANT_FILTER,
  '032_add_imp_oops_boot_id': MIGRATION_032_ADD_IMP_OOPS_BOOT_ID,
  '033_add_imp_oops_hold': MIGRATION_033_ADD_IMP_OOPS_HOLD,
  '034_add_better_auth': MIGRATION_034_ADD_BETTER_AUTH,
  '035_drop_old_oauth': MIGRATION_035_DROP_OLD_OAUTH,
  '036_keep_broker_audit_of_destroyed_imps': MIGRATION_036_KEEP_BROKER_AUDIT_OF_DESTROYED_IMPS,
  '037_add_image_last_used': MIGRATION_037_ADD_IMAGE_LAST_USED,
  '038_add_image_removals': MIGRATION_038_ADD_IMAGE_REMOVALS,
  '039_add_image_pins': MIGRATION_039_ADD_IMAGE_PINS,
  '040_add_image_received_digests': MIGRATION_040_ADD_IMAGE_RECEIVED_DIGESTS,
  '041_add_move_send_steps': MIGRATION_041_ADD_MOVE_SEND_STEPS,
  '042_add_secret_env': MIGRATION_042_ADD_SECRET_ENV,
  '043_merge_secret_kinds': MIGRATION_043_MERGE_SECRET_KINDS,
  '044_add_imp_image_digests': MIGRATION_044_ADD_IMP_IMAGE_DIGESTS,
  '045_add_imp_last_request': MIGRATION_045_ADD_IMP_LAST_REQUEST,
  '046_move_grants_to_mcp_auth': MIGRATION_046_MOVE_GRANTS_TO_MCP_AUTH,
  '047_add_image_aliases': MIGRATION_047_ADD_IMAGE_ALIASES,
  '048_add_image_arch': MIGRATION_048_ADD_IMAGE_ARCH,
  '049_add_imp_vm_id': MIGRATION_049_ADD_IMP_VM_ID,
  '050_drop_imp_pid': MIGRATION_050_DROP_IMP_PID,
  '051_add_imp_spent_memory': MIGRATION_051_ADD_IMP_SPENT_MEMORY,
  '052_add_slot_leases': MIGRATION_052_ADD_SLOT_LEASES,
  '053_add_artifacts': MIGRATION_053_ADD_ARTIFACTS,
  '054_add_artifact_seal_state': MIGRATION_054_ADD_ARTIFACT_SEAL_STATE,
  '055_move_images_and_checkpoints_onto_artifacts':
    MIGRATION_055_MOVE_IMAGES_AND_CHECKPOINTS_ONTO_ARTIFACTS,
  '056_drop_imp_spent_memory': MIGRATION_056_DROP_IMP_SPENT_MEMORY,
  '057_add_imp_owner_project_labels': MIGRATION_057_ADD_IMP_OWNER_PROJECT_LABELS,
  '058_add_broker_audit_imp_project': MIGRATION_058_ADD_BROKER_AUDIT_IMP_PROJECT,
  '059_add_token_grants': MIGRATION_059_ADD_TOKEN_GRANTS,
  '060_add_trusted_issuers': MIGRATION_060_ADD_TRUSTED_ISSUERS,
  '061_add_signed_moves': MIGRATION_061_ADD_SIGNED_MOVES,
  '062_add_secret_github_app': MIGRATION_062_ADD_SECRET_GITHUB_APP,
  '063_add_imp_memory_fork_pending': MIGRATION_063_ADD_IMP_MEMORY_FORK_PENDING,
  '064_add_set_holders_and_move_disks': MIGRATION_064_ADD_SET_HOLDERS_AND_MOVE_DISKS,
  '065_add_set_indexes_and_part_digests': MIGRATION_065_ADD_SET_INDEXES_AND_PART_DIGESTS,
  '066_add_move_send_tickets': MIGRATION_066_ADD_MOVE_SEND_TICKETS,
  '067_add_host_urls_and_set_tickets': MIGRATION_067_ADD_HOST_URLS_AND_SET_TICKETS,
  '068_add_set_ticket_disk_bytes': MIGRATION_068_ADD_SET_TICKET_DISK_BYTES,
  '069_add_imp_move_ticket': MIGRATION_069_ADD_IMP_MOVE_TICKET,
  '070_add_ticket_reissued_from': MIGRATION_070_ADD_TICKET_REISSUED_FROM,
  '071_add_system_drive_artifacts': MIGRATION_071_ADD_SYSTEM_DRIVE_ARTIFACTS,
  '072_add_set_ticket_warm': MIGRATION_072_ADD_SET_TICKET_WARM,
  '073_add_broker_audit_detail': MIGRATION_073_ADD_BROKER_AUDIT_DETAIL,
  '074_add_set_ticket_format': MIGRATION_074_ADD_SET_TICKET_FORMAT,
  '075_add_grant_scope': MIGRATION_075_ADD_GRANT_SCOPE,
  '076_add_set_move_checkpoints': MIGRATION_076_ADD_SET_MOVE_CHECKPOINTS,
  '077_add_trusted_host_grants': MIGRATION_077_ADD_TRUSTED_HOST_GRANTS,
  '078_end_stream_moves': MIGRATION_078_END_STREAM_MOVES,
  '079_name_github_app_owners': MIGRATION_079_NAME_GITHUB_APP_OWNERS,
  '080_add_imp_service_ports': MIGRATION_080_ADD_IMP_SERVICE_PORTS,
  '081_retain_handovers': MIGRATION_081_RETAIN_HANDOVERS,
  '082_add_imp_disk_and_fault': MIGRATION_082_ADD_IMP_DISK_AND_FAULT,
  '083_add_imp_claim': MIGRATION_083_ADD_IMP_CLAIM,
  '084_label_file_holds': MIGRATION_084_LABEL_FILE_HOLDS,
  '085_add_artifact_arrivals': MIGRATION_085_ADD_ARTIFACT_ARRIVALS,
  '086_add_image_file_metadata': MIGRATION_086_ADD_IMAGE_FILE_METADATA,
};

// the durable package numbers its migrations apart from impd's, so they keep a table of their own:
// in one table, impd's next migration would sort before the durable ones that already ran
const IMPD_MIGRATION_TABLE = 'kysely_migration';
const DURABLE_MIGRATION_TABLE = 'kysely_migration_durable';

export async function runMigrations<T>(db: Kysely<T>): Promise<void> {
  const ran = await readKnownMigrations(db);

  // Kysely's migrators check their tables and take their lock even when nothing is pending, which
  // costs each open of a migrated database about 4 ms
  if (
    isEveryMigrationRun(ran.impd, MIGRATIONS) &&
    isEveryMigrationRun(ran.durable, durableMigrations)
  ) {
    return;
  }

  await runImpMigrations(db, MIGRATIONS, ran.impd);

  const durable = new Migrator({
    db,
    provider: buildProvider(durableMigrations),
    migrationTableName: DURABLE_MIGRATION_TABLE,
    migrationLockTableName: `${DURABLE_MIGRATION_TABLE}_lock`,
  });

  const durableResult = await durable.migrateToLatest();

  requireMigrated(durableResult);
}

export function readKnownMigrations<T>(db: Kysely<T>) {
  return readKnownMigrationHistory((table) => readRanMigrations(db, table));
}

export async function readKnownMigrationHistory(
  read: (table: typeof IMPD_MIGRATION_TABLE | typeof DURABLE_MIGRATION_TABLE) => Promise<unknown>,
) {
  const impdRows = await read(IMPD_MIGRATION_TABLE);

  const impd = requireKnownMigrations(impdRows, MIGRATIONS);

  const durableRows = await read(DURABLE_MIGRATION_TABLE);

  const durable = requireKnownMigrations(durableRows, durableMigrations);

  return { impd, durable };
}

interface RanMigration {
  readonly name: string;
  readonly timestamp: unknown;
}

// true only when Kysely would find nothing to run and nothing to refuse: it refuses a history with a
// timestamp it can't read, or one whose run order differs from the order of the names
export function isEveryMigrationRun(
  ran: readonly RanMigration[],
  migrations: Readonly<Record<string, Migration>>,
): boolean {
  const runs = ran.map((migration) => ({
    name: migration.name,
    ranAtMs:
      typeof migration.timestamp === 'string' ? new Date(migration.timestamp).getTime() : NaN,
  }));

  if (runs.some((run) => Number.isNaN(run.ranAtMs))) {
    return false;
  }

  const runOrder = runs
    .toSorted(
      (first, second) => first.ranAtMs - second.ranAtMs || first.name.localeCompare(second.name),
    )
    .map((run) => run.name);

  return Bun.deepEquals(runOrder, Object.keys(migrations).toSorted());
}

const RanMigrationsSchema = z.array(z.object({ name: z.string(), timestamp: z.unknown() }));

async function readRanMigrations<T>(db: Kysely<T>, table: string): Promise<unknown> {
  const found = await sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${table}
  `.execute(db);

  if (found.rows.length === 0) {
    return [];
  }

  const executed = await sql`SELECT name, timestamp FROM ${sql.table(table)}`.execute(db);

  return executed.rows;
}

// Kysely's own refusal names only the missing migration, not both schema versions.
function requireKnownMigrations(
  rows: unknown,
  migrations: Readonly<Record<string, Migration>>,
): readonly RanMigration[] {
  const ran = RanMigrationsSchema.parse(rows);

  const unknown = ran
    .map((migration) => migration.name)
    .filter((name) => !Object.hasOwn(migrations, name));

  if (unknown.length === 0) {
    return ran;
  }

  const newest = unknown.toSorted().at(-1) ?? '';
  const known = Object.keys(migrations).toSorted().at(-1) ?? '';

  throw new Error(
    `the database is at migration ${newest}, newer than this impd's last, ${known}: start the impd that wrote it or a newer one, or restore an older database copy (docs/guides/operations.md#database-copy-and-restore)`,
  );
}

async function runImpMigrations<T>(
  db: Kysely<T>,
  migrations: Readonly<Record<string, Migration>>,
  ran: readonly RanMigration[],
  target?: string,
): Promise<void> {
  const legacy = '081_retain_handovers';

  if (target !== undefined && target <= legacy) {
    const migrator = new Migrator({ db, provider: buildProvider(migrations) });

    const result = await migrator.migrateTo(target);

    requireMigrated(result);

    return;
  }

  // Older migrations start their own transactions. Give Kysely only those names here so it
  // cannot roll back a newer migration that another connection finished in the meantime.
  if (!ran.some((row) => row.name >= legacy)) {
    const earlier = Object.entries(migrations).filter(([name]) => name <= legacy);

    const migrator = new Migrator({ db, provider: buildProvider(Object.fromEntries(earlier)) });

    const result = await migrator.migrateToLatest();

    requireMigrated(result);
  }

  // On SQLite Kysely commits each migration separately from its marker. Keep both on one
  // connection and commit them together so an older daemon cannot open a half-upgraded database.
  await db.connection().execute(async (connection) => {
    await sql`BEGIN IMMEDIATE`.execute(connection);

    try {
      const migrator = new Migrator({ db: connection, provider: buildProvider(migrations) });

      const result =
        target === undefined ? await migrator.migrateToLatest() : await migrator.migrateTo(target);

      requireMigrated(result);

      await sql`COMMIT`.execute(connection);
    } catch (error) {
      await sql`ROLLBACK`.execute(connection);

      throw error;
    }
  });
}

function buildProvider(migrations: Readonly<Record<string, Migration>>): MigrationProvider {
  return { getMigrations: () => Promise.resolve({ ...migrations }) };
}

/* @internal */
export async function runMigrationsTo<T>(
  db: Kysely<T>,
  name: string,
  migrations: Readonly<Record<string, Readonly<Migration>>> = MIGRATIONS,
): Promise<void> {
  const rows = await readRanMigrations(db, IMPD_MIGRATION_TABLE);

  const ran = requireKnownMigrations(rows, migrations);

  await runImpMigrations(db, migrations, ran, name);
}

function requireMigrated(result: MigrationResultSet): void {
  if (result.error === undefined) {
    return;
  }

  if (result.error instanceof Error) {
    throw result.error;
  }

  throw new Error('kysely migration failed', { cause: result.error });
}
