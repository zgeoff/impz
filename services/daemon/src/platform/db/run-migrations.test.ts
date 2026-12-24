import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { durableMigrations } from '@impz/durable';
import { formatRunPrefix } from '@impz/testing/stand-in/platform/format-run-prefix';
import { readRunOwner } from '@impz/testing/stand-in/platform/read-run-owner';
import { openMCPAuthAdmin } from '@zgeoff/mcp-auth';
import { sql } from 'kysely';
import invariant from 'tiny-invariant';
import { createSecretFiles } from '../../network/broker/secrets/secret-files';
import { createMigratedDatabaseFile } from '../../test-utils/platform/create-migrated-database-file';
import { createUnmigratedDatabase } from '../../test-utils/platform/create-unmigrated-database';
import { listGrantedRules } from './create-checked-grant';
import { readImpByName } from './list-imps';
import { readNames } from './read-names';
import {
  MIGRATIONS,
  isEveryMigrationRun,
  runFeatureMigrations,
  runMigrations,
  runMigrationsTo,
} from './run-migrations';

test('#runMigrations migrates an empty database to the last migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

  const ran = await sql`SELECT name FROM kysely_migration ORDER BY name`.execute(db);

  expect(readNames(ran.rows)).toStrictEqual(Object.keys(MIGRATIONS).toSorted());
});

test('#runMigrations runs the migrations a database has not run yet, after the ones it ran', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '002_add_imp_http_port');
  await runMigrations(db);

  const ran = await sql`SELECT name FROM kysely_migration ORDER BY name`.execute(db);

  expect(readNames(ran.rows)).toStrictEqual(Object.keys(MIGRATIONS).toSorted());
});

test.each([
  [
    'every migration, in the order of their names',
    [
      { name: '001_first', timestamp: '2026-01-01T00:00:00.000Z' },
      { name: '002_second', timestamp: '2026-01-02T00:00:00.000Z' },
    ],
    true,
  ],
  [
    'every migration at one time',
    [
      { name: '002_second', timestamp: '2026-01-01T00:00:00.000Z' },
      { name: '001_first', timestamp: '2026-01-01T00:00:00.000Z' },
    ],
    true,
  ],
  [
    'every migration, out of the order of their names',
    [
      { name: '001_first', timestamp: '2026-01-02T00:00:00.000Z' },
      { name: '002_second', timestamp: '2026-01-01T00:00:00.000Z' },
    ],
    false,
  ],
  [
    'every migration, one at a time it cannot read',
    [
      { name: '001_first', timestamp: 'invalid' },
      { name: '002_second', timestamp: '2026-01-02T00:00:00.000Z' },
    ],
    false,
  ],
  [
    'every migration, one at a time that is not text',
    [
      { name: '001_first', timestamp: 1 },
      { name: '002_second', timestamp: '2026-01-02T00:00:00.000Z' },
    ],
    false,
  ],
  [
    'all but the last migration',
    [{ name: '001_first', timestamp: '2026-01-01T00:00:00.000Z' }],
    false,
  ],
  ['no migration', [], false],
])('#isEveryMigrationRun reads a database that ran %s as %p', (_label, ran, expected) => {
  const migrations = {
    '001_first': { up: () => Promise.resolve() },
    '002_second': { up: () => Promise.resolve() },
  };

  expect(isEveryMigrationRun(ran, migrations)).toStrictEqual(expected);
});

test('#runMigrations runs the durable migrations of a database that ran every impd migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, Object.keys(MIGRATIONS).toSorted().at(-1) ?? '');
  await runMigrations(db);

  const ran = await sql`SELECT name FROM kysely_migration_durable ORDER BY name`.execute(db);

  expect(readNames(ran.rows)).toStrictEqual(Object.keys(durableMigrations).toSorted());
});

test('#runMigrations refuses a migrated database whose run of a migration has a time it cannot read', async () => {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

  await sql`UPDATE kysely_migration SET timestamp = 'invalid' WHERE name = '001_create_initial_schema'`.execute(
    db,
  );

  await expect(runMigrations(db)).rejects.toThrow(/corrupted migrations/u);
});

test('#runMigrations keeps the name of each migration a released impd ran', () => {
  expect(Object.keys(MIGRATIONS).toSorted()).toIncludeAllMembers([
    '001_create_initial_schema',
    '002_add_imp_http_port',
    '003_add_broker',
    '004_add_api_audit',
    '005_add_disk_sizes',
    '006_add_tokens',
    '007_add_egress_allow',
    '008_add_token_ssh_keys',
    '009_add_imp_cpu',
    '010_add_image_source',
    '011_add_public_exposure',
    '012_add_networks',
    '013_add_imp_leases',
    '014_add_moves',
    '015_add_cold_boots',
    '016_add_imp_jail_uid',
    '017_add_move_slots',
    '018_add_warm_moves',
    '019_add_imp_max_memory',
    '020_add_grantable_secrets',
    '021_add_broker_sessions',
    '022_add_mcp_oauth',
    '023_add_secret_file_removals',
    '024_add_imp_kind',
    '025_add_api_audit_detail',
    '026_add_secret_oauth',
    '027_add_imp_backup',
    '028_cascade_oauth_tokens',
    '029_add_token_image_ref_prefix',
    '030_add_broker_audit_refusals',
  ]);
});

test('#runMigrations refuses a database a newer impd migrated, naming both versions', async () => {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

  await sql`INSERT INTO kysely_migration (name, timestamp)
    VALUES ('999_from_a_newer_impd', '2030-01-01T00:00:00.000Z')`.execute(db);

  const last = Object.keys(MIGRATIONS).toSorted().at(-1);

  invariant(last !== undefined);

  await expect(runMigrations(db)).rejects.toThrowWithMessage(
    Error,
    `the database is at migration 999_from_a_newer_impd, newer than this impd's last, ${last}: start the impd that wrote it or a newer one, or restore an older database copy (docs/guides/operations.md#database-copy-and-restore)`,
  );
});

test('#runMigrations runs the durable migrations into a table of their own', async () => {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

  const ran = await sql`
    SELECT name FROM kysely_migration_durable ORDER BY name
  `.execute(db);

  expect(readNames(ran.rows)).toStrictEqual(Object.keys(durableMigrations).toSorted());
});

test('#runMigrations refuses a database with a durable migration this impd does not know', async () => {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

  await sql`INSERT INTO kysely_migration_durable (name, timestamp)
    VALUES ('durable_999_from_a_newer_impd', '2030-01-01T00:00:00.000Z')`.execute(db);

  await expect(runMigrations(db)).rejects.toThrow(/durable_999_from_a_newer_impd/u);
});

test('#runMigrations runs nothing on a database file a newer impd migrated', async () => {
  const prefix = formatRunPrefix(readRunOwner());
  const directory = mkdtempSync(join(tmpdir(), `${prefix}imp-migrate-`));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const names = Object.keys(MIGRATIONS).toSorted();
  const older = names.at(-2);

  invariant(older !== undefined);

  await createMigratedDatabaseFile(join(directory, 'imp.sqlite'), older);

  const db = createUnmigratedDatabase(join(directory, 'imp.sqlite'));

  await sql`INSERT INTO kysely_migration (name, timestamp)
    VALUES ('999_from_a_newer_impd', '2030-01-01T00:00:00.000Z')`.execute(db);

  const last = names.at(-1);

  invariant(last !== undefined);

  // the refusal's own message: Kysely also rejects a migration it does not
  // know, so only the message shows that impd refused before Kysely ran
  await expect(runMigrations(db)).rejects.toThrowWithMessage(
    Error,
    `the database is at migration 999_from_a_newer_impd, newer than this impd's last, ${last}: start the impd that wrote it or a newer one, or restore an older database copy (docs/guides/operations.md#database-copy-and-restore)`,
  );

  const ran = await sql`SELECT name FROM kysely_migration ORDER BY name`.execute(db);

  expect(readNames(ran.rows)).toStrictEqual([...names.slice(0, -1), '999_from_a_newer_impd']);
});

test('#runMigrations rethrows the error of a migration that fails', async () => {
  const db = createUnmigratedDatabase();

  await sql`CREATE TABLE images (id TEXT)`.execute(db);

  await expect(runMigrations(db)).rejects.toThrowWithMessage(
    Error,
    'table "images" already exists',
  );
});

test('#runMigrationsTo rethrows the error a migration throws', async () => {
  const db = createUnmigratedDatabase();

  const failed = runMigrationsTo(db, '001_fails', {
    '001_fails': { up: () => Promise.reject(new Error('the disk went away')) },
  });

  await expect(failed).rejects.toThrowWithMessage(Error, 'the disk went away');
});

test('#runMigrationsTo wraps a failure that is not an Error, keeping it as the cause', async () => {
  const db = createUnmigratedDatabase();

  const failed = runMigrationsTo(db, '001_fails', {
    // oxlint-disable-next-line prefer-promise-reject-errors -- the non-Error a migration may throw is the case under test
    '001_fails': { up: () => Promise.reject('the disk went away') },
  });

  await expect(failed).rejects.toMatchObject({
    message: 'kysely migration failed',
    cause: 'the disk went away',
  });
});

test('#runMigrationsTo stops at the migration it names', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '002_add_imp_http_port');

  const ran = await sql`SELECT name FROM kysely_migration ORDER BY name`.execute(db);

  expect(readNames(ran.rows)).toStrictEqual(['001_create_initial_schema', '002_add_imp_http_port']);
});

test('#runMigrations numbers existing imps in order of creation in the jail uid migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '011_add_public_exposure');

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img', 'base', 'imp/base:latest', 'sha256:0', 1, 0)`.execute(db);

  await sql`INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip,
    created_at, last_active_at)
    VALUES ('late', 'late', 'img', 'stopped', 1, 512, 20, 'late', 20, 0),
      ('early', 'early', 'img', 'stopped', 1, 512, 10, 'early', 10, 0)`.execute(db);

  await runMigrations(db);

  const rows = await db.selectFrom('imps').select(['id', 'jail_uid']).orderBy('id').execute();

  expect(rows).toStrictEqual([
    { id: 'early', jail_uid: 900_000 },
    { id: 'late', jail_uid: 900_001 },
  ]);
});

test('#runMigrations gives each secret its own generation in the grantable migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '019_add_imp_max_memory');

  await sql`INSERT INTO secrets (name, kind, rules, created_at)
    VALUES ('gh', 'custom', '[]', 0), ('npm', 'custom', '[]', 0)`.execute(db);

  await runMigrations(db);

  const secrets = await db
    .selectFrom('secrets')
    .select(['name', 'generation'])
    .orderBy('name')
    .execute();

  expect(secrets).toStrictEqual([
    { name: 'gh', generation: expect.toSatisfy((hex: string) => /^[0-9a-f]{32}$/v.test(hex)) },
    { name: 'npm', generation: expect.toSatisfy((hex: string) => /^[0-9a-f]{32}$/v.test(hex)) },
  ]);

  expect(new Set(secrets.map((row) => row.generation)).size).toBe(2);
});

test('#runMigrations keeps each secret’s value in its old file in the grantable migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '019_add_imp_max_memory');

  await sql`INSERT INTO secrets (name, kind, rules, created_at)
    VALUES ('gh', 'custom', '[]', 0), ('npm', 'custom', '[]', 0)`.execute(db);

  await runMigrations(db);

  const secrets = await db
    .selectFrom('secrets')
    .select(['name', 'value_file'])
    .orderBy('name')
    .execute();

  expect(secrets).toStrictEqual([
    { name: 'gh', value_file: 'gh' },
    { name: 'npm', value_file: 'npm' },
  ]);
});

test('#runMigrations gives a grant its secret’s generation in the grantable migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '019_add_imp_max_memory');

  await sql`INSERT INTO secrets (name, kind, rules, created_at)
    VALUES ('gh', 'custom', '[]', 0)`.execute(db);

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img', 'base', 'imp/base:latest', 'sha256:0', 1, 0)`.execute(db);

  await sql`INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip,
    created_at, last_active_at)
    VALUES ('imp', 'dev', 'img', 'stopped', 1, 512, 0, 'ip', 0, 0)`.execute(db);

  await sql`INSERT INTO grants (imp_id, secret_name) VALUES ('imp', 'gh')`.execute(db);

  await runMigrations(db);

  const secret = await db
    .selectFrom('secrets')
    .select('generation')
    .where('name', '=', 'gh')
    .executeTakeFirstOrThrow();

  const grants = await db.selectFrom('grants').selectAll().execute();

  expect(grants).toStrictEqual([
    {
      imp_id: 'imp',
      secret_name: 'gh',
      secret_generation: secret.generation,
      filter: null,
      scope: null,
      repo_pins: null,
    },
  ]);
});

test('#runMigrations lets a token grant no secret in the grantable migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '019_add_imp_max_memory');

  await sql`INSERT INTO tokens (id, name, secret_hash, scope, imps, created_at)
    VALUES ('t', 'ci', 'hash', 'manage', '["dev-*"]', 0)`.execute(db);

  await runMigrations(db);

  const token = await db
    .selectFrom('tokens')
    .select('grantable')
    .where('id', '=', 't')
    .executeTakeFirstOrThrow();

  expect(token.grantable).toBe('[]');
});

test('#runMigrations lets an existing token add no image in the image ref prefix migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '028_cascade_oauth_tokens');

  await sql`INSERT INTO tokens (id, name, secret_hash, scope, imps, grantable, created_at)
    VALUES ('t', 'ci', 'hash', 'manage', '["dev-*"]', '[]', 0)`.execute(db);

  await runMigrations(db);

  const token = await db
    .selectFrom('tokens')
    .select('image_ref_prefix')
    .where('id', '=', 't')
    .executeTakeFirstOrThrow();

  expect(token.image_ref_prefix).toBeNull();
});

test('#runMigrations leaves every existing grant on the whole host in the grant filter migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '030_add_broker_audit_refusals');

  await sql`INSERT INTO secrets (name, kind, rules, created_at, generation, value_file)
    VALUES ('gh', 'custom', '[]', 0, 'g1', 'gh-file')`.execute(db);

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img', 'base', 'imp/base:latest', 'sha256:0', 1, 0)`.execute(db);

  await sql`INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip,
    created_at, last_active_at)
    VALUES ('imp', 'dev', 'img', 'stopped', 1, 512, 0, 'ip', 0, 0)`.execute(db);

  await sql`INSERT INTO grants (imp_id, secret_name, secret_generation)
    VALUES ('imp', 'gh', 'g1')`.execute(db);

  await runMigrations(db);

  const grants = await db.selectFrom('grants').selectAll().execute();

  expect(grants).toStrictEqual([
    {
      imp_id: 'imp',
      secret_name: 'gh',
      secret_generation: 'g1',
      filter: null,
      scope: null,
      repo_pins: null,
    },
  ]);
});

test('#runMigrations leaves the broker reading the old value file in the grantable migration', async () => {
  const prefix = formatRunPrefix(readRunOwner());
  const dataDir = mkdtempSync(join(tmpdir(), `${prefix}imp-migrate-`));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '019_add_imp_max_memory');

  const files = createSecretFiles(dataDir);

  files.write('gh', 'old-value');

  const rules = JSON.stringify([
    { host: 'api.example.com', header: 'authorization', scheme: 'bearer' },
  ]);

  await sql`INSERT INTO secrets (name, kind, rules, created_at)
    VALUES ('gh', 'custom', ${rules}, 0)`.execute(db);

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img', 'base', 'imp/base:latest', 'sha256:0', 1, 0)`.execute(db);

  await sql`INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip,
    created_at, last_active_at)
    VALUES ('imp', 'dev', 'img', 'stopped', 1, 512, 0, 'ip', 0, 0)`.execute(db);

  await sql`INSERT INTO grants (imp_id, secret_name) VALUES ('imp', 'gh')`.execute(db);

  await runMigrations(db);

  const granted = await listGrantedRules(db, 'imp');

  expect(granted.map((each) => files.read(each.valueFile))).toStrictEqual(['old-value']);
});

test('#runMigrations leaves existing secrets without an oauth config in the oauth migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '025_add_api_audit_detail');

  await sql`INSERT INTO secrets (name, kind, rules, created_at, generation, value_file)
    VALUES ('gh', 'custom', '[]', 0, 'g', 'gh.a1')`.execute(db);

  await runMigrations(db);

  const rows = await db.selectFrom('secrets').select(['name', 'oauth']).execute();

  expect(rows).toStrictEqual([{ name: 'gh', oauth: null }]);
});

test('#runMigrations keeps every OAuth token in the token cascade migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '027_add_imp_backup');

  await sql`INSERT INTO tokens (id, name, secret_hash, scope, imps, created_at)
    VALUES ('tok', 'laptop', 'h', 'admin', NULL, 0)`.execute(db);

  await sql`INSERT INTO oauth_clients (id, name, redirect_uris, created_at)
    VALUES ('client', 'claude', '[]', 0)`.execute(db);

  await sql`INSERT INTO oauth_grants (id, client_id, token_id, scope, imps, resource, created_at)
    VALUES ('grant', 'client', 'tok', 'admin', NULL, 'https://impd.test/mcp', 0)`.execute(db);

  await sql`INSERT INTO oauth_tokens
    (id, grant_id, kind, secret_hash, created_at, expires_at, spent_at)
    VALUES ('access', 'grant', 'access', 'ha', 1, 2, NULL),
      ('refresh', 'grant', 'refresh', 'hr', 3, 4, 5)`.execute(db);

  await runMigrationsTo(db, '028_cascade_oauth_tokens');

  const rows = await sql`SELECT * FROM oauth_tokens ORDER BY id`.execute(db);

  expect(rows.rows).toStrictEqual([
    {
      id: 'access',
      grant_id: 'grant',
      kind: 'access',
      secret_hash: 'ha',
      created_at: 1,
      expires_at: 2,
      spent_at: null,
    },
    {
      id: 'refresh',
      grant_id: 'grant',
      kind: 'refresh',
      secret_hash: 'hr',
      created_at: 3,
      expires_at: 4,
      spent_at: 5,
    },
  ]);
});

test('#runMigrations makes a grant’s delete remove its tokens in the token cascade migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '027_add_imp_backup');

  await sql`INSERT INTO tokens (id, name, secret_hash, scope, imps, created_at)
    VALUES ('tok', 'laptop', 'h', 'admin', NULL, 0)`.execute(db);

  await sql`INSERT INTO oauth_clients (id, name, redirect_uris, created_at)
    VALUES ('client', 'claude', '[]', 0)`.execute(db);

  await sql`INSERT INTO oauth_grants (id, client_id, token_id, scope, imps, resource, created_at)
    VALUES ('gone', 'client', 'tok', 'admin', NULL, 'https://impd.test/mcp', 0),
      ('kept', 'client', 'tok', 'admin', NULL, 'https://impd.test/mcp', 0)`.execute(db);

  await sql`INSERT INTO oauth_tokens
    (id, grant_id, kind, secret_hash, created_at, expires_at, spent_at)
    VALUES ('gone-access', 'gone', 'access', 'h1', 0, 1, NULL),
      ('kept-access', 'kept', 'access', 'h2', 0, 1, NULL)`.execute(db);

  await runMigrationsTo(db, '028_cascade_oauth_tokens');

  await sql`DELETE FROM oauth_grants WHERE id = 'gone'`.execute(db);

  const rows = await sql`SELECT id FROM oauth_tokens`.execute(db);

  expect(rows.rows).toStrictEqual([{ id: 'kept-access' }]);
});

test('#runMigrations keeps the OAuth token indexes in the token cascade migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '028_cascade_oauth_tokens');

  const indexes = await sql`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'index' AND tbl_name = 'oauth_tokens' AND sql IS NOT NULL
    ORDER BY name
  `.execute(db);

  expect(indexes.rows).toStrictEqual([
    {
      name: 'oauth_tokens_expires_at',
      sql: 'CREATE INDEX "oauth_tokens_expires_at" on "oauth_tokens" ("expires_at")',
    },
    {
      name: 'oauth_tokens_grant_id',
      sql: 'CREATE INDEX "oauth_tokens_grant_id" on "oauth_tokens" ("grant_id")',
    },
  ]);
});

test('#runMigrations keeps every broker audit row as a sent request in the refusals migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '029_add_token_image_ref_prefix');

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img', 'base', 'imp/base:latest', 'sha256:0', 1, 0)`.execute(db);

  await sql`INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip,
    created_at, last_active_at)
    VALUES ('imp', 'dev', 'img', 'stopped', 1, 512, 0, 'ip', 0, 0)`.execute(db);

  await sql`INSERT INTO broker_audit (id, imp_id, secret_name, at, method, host, path, status,
    request_bytes, response_bytes, duration_ms)
    VALUES (7, 'imp', 'gh', 1, 'GET', 'api.github.com', '/user', 200, 2, 3, 4)`.execute(db);

  await runMigrations(db);

  const rows = await db.selectFrom('broker_audit').selectAll().execute();

  expect(rows).toStrictEqual([
    {
      id: 7,
      imp_id: 'imp',
      imp_name: 'dev',
      imp_project: null,
      secret_name: 'gh',
      at: 1,
      method: 'GET',
      host: 'api.github.com',
      path: '/user',
      status: 200,
      request_bytes: 2,
      response_bytes: 3,
      duration_ms: 4,
      reason: null,
      detail: null,
    },
  ]);
});

test('#runMigrations makes an imp’s delete remove its broker audit rows in the refusals migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '029_add_token_image_ref_prefix');

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img', 'base', 'imp/base:latest', 'sha256:0', 1, 0)`.execute(db);

  await sql`INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip,
    created_at, last_active_at)
    VALUES ('gone', 'dev', 'img', 'stopped', 1, 512, 0, 'ip-1', 0, 0),
      ('kept', 'ops', 'img', 'stopped', 1, 512, 1, 'ip-2', 0, 0)`.execute(db);

  await sql`INSERT INTO broker_audit (imp_id, secret_name, at, method, host, path, status,
    request_bytes, response_bytes, duration_ms)
    VALUES ('gone', 'gh', 1, 'GET', 'api.github.com', '/user', 200, 0, 0, 0),
      ('kept', 'gh', 1, 'GET', 'api.github.com', '/user', 200, 0, 0, 0)`.execute(db);

  await runMigrationsTo(db, '030_add_broker_audit_refusals');

  await db.deleteFrom('imps').where('id', '=', 'gone').execute();

  const rows = await db.selectFrom('broker_audit').select('imp_id').execute();

  expect(rows).toStrictEqual([{ imp_id: 'kept' }]);
});

test('#runMigrations keeps every broker audit row with its imp’s name in the kept-audit migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '035_drop_old_oauth');

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img', 'base', 'imp/base:latest', 'sha256:0', 1, 0)`.execute(db);

  await sql`INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip,
    created_at, last_active_at)
    VALUES ('imp-1', 'dev', 'img', 'stopped', 1, 512, 0, 'ip-1', 0, 0),
      ('imp-2', 'ops', 'img', 'stopped', 1, 512, 1, 'ip-2', 0, 0)`.execute(db);

  await sql`INSERT INTO broker_audit (id, imp_id, secret_name, at, method, host, path, status,
    request_bytes, response_bytes, duration_ms, reason)
    VALUES (3, 'imp-1', 'gh', 1, 'GET', 'api.github.com', '/user', 200, 2, 3, 4, NULL),
      (9, 'imp-2', NULL, 5, 'CONNECT', 'example.com', NULL, 403, 0, 0, 6, 'egress-policy')`.execute(
    db,
  );

  await runMigrations(db);

  const rows = await db.selectFrom('broker_audit').selectAll().orderBy('id').execute();

  expect(rows).toStrictEqual([
    {
      id: 3,
      imp_id: 'imp-1',
      imp_name: 'dev',
      imp_project: null,
      secret_name: 'gh',
      at: 1,
      method: 'GET',
      host: 'api.github.com',
      path: '/user',
      status: 200,
      request_bytes: 2,
      response_bytes: 3,
      duration_ms: 4,
      reason: null,
      detail: null,
    },
    {
      id: 9,
      imp_id: 'imp-2',
      imp_name: 'ops',
      imp_project: null,
      secret_name: null,
      at: 5,
      method: 'CONNECT',
      host: 'example.com',
      path: null,
      status: 403,
      request_bytes: 0,
      response_bytes: 0,
      duration_ms: 6,
      reason: 'egress-policy',
      detail: null,
    },
  ]);
});

test('#runMigrations keeps a broker audit row whose imp is gone, under its imp id, in the kept-audit migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '035_drop_old_oauth');

  await sql`PRAGMA foreign_keys = OFF`.execute(db);

  await sql`INSERT INTO broker_audit (id, imp_id, secret_name, at, method, host, path, status,
    request_bytes, response_bytes, duration_ms, reason)
    VALUES (4, 'gone', 'gh', 1, 'GET', 'api.github.com', '/user', 200, 2, 3, 5, NULL)`.execute(db);

  await sql`PRAGMA foreign_keys = ON`.execute(db);

  await runMigrations(db);

  const rows = await db.selectFrom('broker_audit').selectAll().execute();

  expect(rows).toStrictEqual([
    {
      id: 4,
      imp_id: 'gone',
      imp_name: 'gone',
      imp_project: null,
      secret_name: 'gh',
      at: 1,
      method: 'GET',
      host: 'api.github.com',
      path: '/user',
      status: 200,
      request_bytes: 2,
      response_bytes: 3,
      duration_ms: 5,
      reason: null,
      detail: null,
    },
  ]);
});

test('#runMigrations keeps an imp’s broker audit rows past its delete in the kept-audit migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '035_drop_old_oauth');

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img', 'base', 'imp/base:latest', 'sha256:0', 1, 0)`.execute(db);

  await sql`INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip,
    created_at, last_active_at)
    VALUES ('gone', 'dev', 'img', 'stopped', 1, 512, 0, 'ip-1', 0, 0)`.execute(db);

  await sql`INSERT INTO broker_audit (imp_id, secret_name, at, method, host, path, status,
    request_bytes, response_bytes, duration_ms)
    VALUES ('gone', 'gh', 1, 'GET', 'api.github.com', '/user', 200, 0, 0, 0)`.execute(db);

  await runMigrations(db);

  await db.deleteFrom('imps').where('id', '=', 'gone').execute();

  await db
    .insertInto('broker_audit')
    .values({
      imp_id: 'gone',
      imp_name: 'dev',
      imp_project: null,
      secret_name: 'gh',
      at: 2,
      method: 'GET',
      host: 'api.github.com',
      path: '/late',
      status: 200,
      request_bytes: 0,
      response_bytes: 0,
      duration_ms: 0,
      reason: null,
    })
    .execute();

  const rows = await db.selectFrom('broker_audit').select(['imp_name', 'path']).execute();

  expect(rows).toStrictEqual([
    { imp_name: 'dev', path: '/user' },
    { imp_name: 'dev', path: '/late' },
  ]);
});

test('#runMigrations keeps the broker audit index through the table copies', async () => {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

  const indexes = await sql`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'index' AND tbl_name = 'broker_audit' AND sql IS NOT NULL
  `.execute(db);

  expect(indexes.rows).toStrictEqual([
    {
      name: 'broker_audit_imp_id',
      sql: 'CREATE INDEX "broker_audit_imp_id" on "broker_audit" ("imp_id", "id")',
    },
  ]);
});

test('#runMigrations adds only the oops boot id column to the imps in the oops boot id migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '031_add_grant_filter');

  const before = await sql`
    SELECT name, type, "notnull", dflt_value FROM pragma_table_info('imps')
  `.execute(db);

  await runMigrationsTo(db, '032_add_imp_oops_boot_id');

  const after = await sql`
    SELECT name, type, "notnull", dflt_value FROM pragma_table_info('imps')
  `.execute(db);

  expect(after.rows).toStrictEqual([
    ...before.rows,
    { name: 'oops_boot_id', type: 'TEXT', notnull: 0, dflt_value: null },
  ]);
});

test('#runMigrations keeps a kernel oops hold an older impd wrote in the oops boot id migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '031_add_grant_filter');

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img', 'base', 'imp/base:latest', 'sha256:0', 1, 0)`.execute(db);

  await sql`INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip,
    created_at, last_active_at, error)
    VALUES ('imp', 'dev', 'img', 'stopped', 1, 512, 0, 'ip', 0, 0,
      'a kernel oops killed firecracker')`.execute(db);

  await runMigrations(db);

  const imp = await readImpByName(db, 'dev');

  expect(imp).toMatchObject({ error: 'a kernel oops killed firecracker', oopsBootId: null });
});

test('#runMigrations adds only the oops hold column to the imps in the oops hold migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '032_add_imp_oops_boot_id');

  const before = await sql`
    SELECT name, type, "notnull", dflt_value FROM pragma_table_info('imps')
  `.execute(db);

  await runMigrationsTo(db, '033_add_imp_oops_hold');

  const after = await sql`
    SELECT name, type, "notnull", dflt_value FROM pragma_table_info('imps')
  `.execute(db);

  expect(after.rows).toStrictEqual([
    ...before.rows,
    { name: 'oops_hold', type: 'INTEGER', notnull: 1, dflt_value: '0' },
  ]);
});

test('#runMigrations carries each kernel oops hold into its own column in the oops hold migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '032_add_imp_oops_boot_id');

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img', 'base', 'imp/base:latest', 'sha256:0', 1, 0)`.execute(db);

  await sql`INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip,
    created_at, last_active_at, error, oops_boot_id)
    VALUES
      ('a', 'held', 'img', 'stopped', 1, 512, 0, 'ip0', 0, 0,
        'a kernel oops killed firecracker', 'boot-1'),
      ('b', 'held-before-032', 'img', 'sleeping', 1, 512, 1, 'ip1', 0, 0,
        'a kernel oops killed firecracker', NULL),
      ('c', 'oom', 'img', 'stopped', 1, 512, 2, 'ip2', 0, 0,
        'its memory limit killed firecracker', NULL),
      ('d', 'fine', 'img', 'stopped', 1, 512, 3, 'ip3', 0, 0, NULL, NULL)`.execute(db);

  await runMigrations(db);

  const imps = await Promise.all(
    ['held', 'held-before-032', 'oom', 'fine'].map((name) => readImpByName(db, name)),
  );

  expect(
    imps.map((imp) => ({
      name: imp?.name,
      hasOopsHold: imp?.hasOopsHold,
      error: imp?.error,
      oopsBootId: imp?.oopsBootId,
    })),
  ).toStrictEqual([
    {
      name: 'held',
      hasOopsHold: true,
      error: 'a kernel oops killed firecracker',
      oopsBootId: 'boot-1',
    },
    {
      name: 'held-before-032',
      hasOopsHold: true,
      error: 'a kernel oops killed firecracker',
      oopsBootId: null,
    },
    {
      name: 'oom',
      hasOopsHold: false,
      error: 'its memory limit killed firecracker',
      oopsBootId: null,
    },
    { name: 'fine', hasOopsHold: false, error: null, oopsBootId: null },
  ]);
});

test('#runMigrations adds only better-auth’s tables in the better-auth migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '033_add_imp_oops_hold');

  const before = await sql`
    SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
  `.execute(db);

  await runMigrationsTo(db, '034_add_better_auth');

  const after = await sql`
    SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
  `.execute(db);

  expect(readNames(after.rows)).toIncludeSameMembers([
    ...readNames(before.rows),
    'user',
    'session',
    'account',
    'verification',
    'oauthClient',
    'oauthResource',
    'oauthClientResource',
    'oauthRefreshToken',
    'oauthAccessToken',
    'oauthConsent',
    'oauthClientAssertion',
  ]);
});

test('#runMigrations refuses a second OAuth client with a name another holds', async () => {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

  await sql`
    INSERT INTO "oauthClient" ("id", "clientId", "name", "redirectUris")
    VALUES ('c1', 'impc_one', 'conn', '[]')
  `.execute(db);

  await expect(
    sql`
      INSERT INTO "oauthClient" ("id", "clientId", "name", "redirectUris")
      VALUES ('c2', 'impc_two', 'conn', '[]')
    `.execute(db),
  ).rejects.toThrowWithMessage(Error, /UNIQUE constraint failed: oauthClient\.name/u);
});

test('#runMigrations drops the old OAuth tables, rows and all', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '034_add_better_auth');

  await sql`INSERT INTO tokens (id, name, secret_hash, scope, imps, created_at, grantable)
    VALUES ('tok', 'laptop', 'h', 'manage', NULL, 0, '{}')`.execute(db);

  await sql`INSERT INTO oauth_clients (id, name, redirect_uris, created_at)
    VALUES ('client', 'conn', '[]', 0)`.execute(db);

  await sql`INSERT INTO oauth_grants (id, client_id, token_id, scope, imps, resource, created_at)
    VALUES ('grant', 'client', 'tok', 'manage', NULL, 'https://impd.test/mcp', 0)`.execute(db);

  await sql`INSERT INTO oauth_tokens (id, grant_id, kind, secret_hash, created_at, expires_at)
    VALUES ('access', 'grant', 'access', 'ha', 0, 1)`.execute(db);

  await runMigrations(db);

  const tables = await sql`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name IN ('oauth_clients', 'oauth_grants', 'oauth_tokens')
  `.execute(db);

  expect(tables.rows).toStrictEqual([]);
});

test('#runMigrations lets a token that approved an old OAuth grant be removed', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '034_add_better_auth');

  await sql`INSERT INTO tokens (id, name, secret_hash, scope, imps, created_at, grantable)
    VALUES ('tok', 'laptop', 'h', 'manage', NULL, 0, '{}')`.execute(db);

  await sql`INSERT INTO oauth_clients (id, name, redirect_uris, created_at)
    VALUES ('client', 'conn', '[]', 0)`.execute(db);

  await sql`INSERT INTO oauth_grants (id, client_id, token_id, scope, imps, resource, created_at)
    VALUES ('grant', 'client', 'tok', 'manage', NULL, 'https://impd.test/mcp', 0)`.execute(db);

  await runMigrations(db);

  const removed = await db.deleteFrom('tokens').where('id', '=', 'tok').executeTakeFirst();

  expect(removed.numDeletedRows).toBe(1n);
});

test('#runMigrations leaves a database the shared OAuth server opens with no setup error', async () => {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

  const admin = await openMCPAuthAdmin({
    database: db,
    scopes: ['read', 'exec', 'manage'],
    tables: { passkey: 'oauth_passkeys', enrollmentToken: 'oauth_enrollment_tokens' },
    clock: { now: Date.now },
    onGrantRevoked: () => {},
  });

  onTestFinished(() => admin.close());

  const grants = await admin.grants.list();

  expect(grants).toStrictEqual([]);
});

test('#runMigrations takes each image’s last use from its newest imp, or its creation, in the image last-use migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '036_keep_broker_audit_of_destroyed_imps');

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('used', 'web-1111111', 'imp/web:1', 'sha256:1', 1, 100),
      ('idle', 'web-2222222', 'imp/web:2', 'sha256:2', 1, 200)`.execute(db);

  await sql`INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip,
    created_at, last_active_at)
    VALUES ('imp-1', 'one', 'used', 'stopped', 1, 512, 0, '10.66.0.2', 300, 0),
      ('imp-2', 'two', 'used', 'stopped', 1, 512, 1, '10.66.0.6', 700, 0)`.execute(db);

  await runMigrations(db);

  const rows = await db.selectFrom('images').select(['id', 'last_used_at']).orderBy('id').execute();

  expect(rows).toStrictEqual([
    { id: 'idle', last_used_at: 200 },
    { id: 'used', last_used_at: 700 },
  ]);
});

test('#runMigrations leaves each image unpinned in the image pin migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '038_add_image_removals');

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at, last_used_at)
    VALUES ('one', 'web-1111111', 'imp/web:1', 'sha256:1', 1, 100, 100)`.execute(db);

  await runMigrations(db);

  const rows = await db.selectFrom('images').select(['id', 'pinned']).execute();

  expect(rows).toStrictEqual([{ id: 'one', pinned: 0 }]);
});

test('#runMigrations adds the image alias table to an existing database', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '046_move_grants_to_mcp_auth');

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at, last_used_at)
    VALUES ('one', 'web-1111111', 'imp/web:1', 'sha256:1', 1, 100, 100)`.execute(db);

  await runMigrations(db);

  await sql`INSERT INTO image_aliases (name, image_id, updated_at) VALUES ('agent', 'one', 200)`.execute(
    db,
  );

  const rows = await db.selectFrom('image_aliases').selectAll().execute();

  expect(rows).toStrictEqual([{ name: 'agent', image_id: 'one', updated_at: 200 }]);
});

test('#runMigrations gives each preset secret its variables in the secret env migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '041_add_move_send_steps');

  await sql`INSERT INTO secrets (name, kind, rules, created_at, generation, value_file)
    VALUES ('claude', 'anthropic', '[]', 0, 'g1', 'claude'),
      ('gh', 'github', '[]', 0, 'g2', 'gh'),
      ('npm', 'npm', '[]', 0, 'g3', 'npm')`.execute(db);

  await runMigrations(db);

  const rows = await db.selectFrom('secrets').select(['name', 'env']).orderBy('name').execute();

  expect(rows).toStrictEqual([
    { name: 'claude', env: '["ANTHROPIC_API_KEY"]' },
    { name: 'gh', env: '["GH_TOKEN","GITHUB_TOKEN"]' },
    { name: 'npm', env: '["NPM_TOKEN"]' },
  ]);
});

test('#runMigrations gives a custom or oauth secret no variables in the secret env migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '041_add_move_send_steps');

  await sql`INSERT INTO secrets (name, kind, rules, created_at, generation, value_file)
    VALUES ('api', 'custom', '[]', 0, 'g1', 'api'),
      ('codex', 'oauth', '[]', 0, 'g2', 'codex')`.execute(db);

  await runMigrations(db);

  const rows = await db.selectFrom('secrets').select(['name', 'env']).orderBy('name').execute();

  expect(rows).toStrictEqual([
    { name: 'api', env: '[]' },
    { name: 'codex', env: '[]' },
  ]);
});

test('#runMigrations makes each secret of an older kind static in the kind merge migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '042_add_secret_env');

  const rules = JSON.stringify([{ host: 'api.example.com', header: 'x-token', scheme: 'raw' }]);

  await sql`INSERT INTO secrets (name, kind, rules, env, created_at, generation, value_file)
    VALUES ('api', 'custom', ${rules}, '[]', 0, 'g1', 'api'),
      ('claude', 'anthropic', '[]', '["ANTHROPIC_API_KEY"]', 0, 'g2', 'claude'),
      ('codex', 'oauth', ${rules}, '[]', 0, 'g3', 'codex'),
      ('gh', 'github', '[]', '["GH_TOKEN","GITHUB_TOKEN"]', 0, 'g4', 'gh'),
      ('npm', 'npm', '[]', '["NPM_TOKEN"]', 0, 'g5', 'npm')`.execute(db);

  await runMigrations(db);

  const rows = await db
    .selectFrom('secrets')
    .select(['name', 'kind', 'rules', 'env', 'generation'])
    .orderBy('name')
    .execute();

  expect(rows).toStrictEqual([
    { name: 'api', kind: 'static', rules, env: '[]', generation: 'g1' },
    { name: 'claude', kind: 'static', rules: '[]', env: '["ANTHROPIC_API_KEY"]', generation: 'g2' },
    { name: 'codex', kind: 'oauth', rules, env: '[]', generation: 'g3' },
    {
      name: 'gh',
      kind: 'static',
      rules: '[]',
      env: '["GH_TOKEN","GITHUB_TOKEN"]',
      generation: 'g4',
    },
    { name: 'npm', kind: 'static', rules: '[]', env: '["NPM_TOKEN"]', generation: 'g5' },
  ]);
});

test('#runMigrations keeps a granted github secret of the older kind working through both secret migrations', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '041_add_move_send_steps');

  const rules = JSON.stringify([
    { host: 'github.com', header: 'authorization', scheme: 'basic', user: 'x-access-token' },
    { host: 'api.github.com', header: 'authorization', scheme: 'bearer' },
    { host: 'uploads.github.com', header: 'authorization', scheme: 'bearer' },
  ]);

  await sql`INSERT INTO secrets (name, kind, rules, created_at, generation, value_file)
    VALUES ('gh', 'github', ${rules}, 0, 'g1', 'gh.a1')`.execute(db);

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at, last_used_at)
    VALUES ('img', 'base', 'imp/base:latest', 'sha256:0', 1, 0, 0)`.execute(db);

  await sql`INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip,
    created_at, last_active_at)
    VALUES ('imp', 'dev', 'img', 'stopped', 1, 512, 0, 'ip', 0, 0)`.execute(db);

  await sql`INSERT INTO grants (imp_id, secret_name, secret_generation)
    VALUES ('imp', 'gh', 'g1')`.execute(db);

  await runMigrations(db);

  const granted = await listGrantedRules(db, 'imp');

  expect(granted).toStrictEqual([
    {
      secretName: 'gh',
      kind: 'static',
      rule: {
        host: 'github.com',
        header: 'authorization',
        scheme: 'basic',
        user: 'x-access-token',
      },
      env: ['GH_TOKEN', 'GITHUB_TOKEN'],
      valueFile: 'gh.a1',
      generation: 'g1',
      githubApp: null,
      filter: null,
      scope: null,
    },
    {
      secretName: 'gh',
      kind: 'static',
      rule: { host: 'api.github.com', header: 'authorization', scheme: 'bearer' },
      env: ['GH_TOKEN', 'GITHUB_TOKEN'],
      valueFile: 'gh.a1',
      generation: 'g1',
      githubApp: null,
      filter: null,
      scope: null,
    },
    {
      secretName: 'gh',
      kind: 'static',
      rule: { host: 'uploads.github.com', header: 'authorization', scheme: 'bearer' },
      env: ['GH_TOKEN', 'GITHUB_TOKEN'],
      valueFile: 'gh.a1',
      generation: 'g1',
      githubApp: null,
      filter: null,
      scope: null,
    },
  ]);
});

test('#runMigrations gives each image no received digest in the received digest migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '039_add_image_pins');

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at, last_used_at)
    VALUES ('one', 'web-1111111', 'imp/web:1', 'sha256:1', 1, 100, 100)`.execute(db);

  await runMigrations(db);

  const rows = await db.selectFrom('images').select(['id', 'received_digest']).execute();

  expect(rows).toStrictEqual([{ id: 'one', received_digest: null }]);
});

test('#runMigrations gives each send in flight the step its marks show in the move step migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '040_add_image_received_digests');

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img', 'base', 'imp/base:latest', 'sha256:0', 1, 0)`.execute(db);

  await sql`INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip,
    created_at, last_active_at, move_state)
    VALUES
      ('a', 'marked', 'img', 'stopped', 1, 512, 0, 'ip0', 0, 0, 'sending'),
      ('b', 'streaming', 'img', 'stopped', 1, 512, 1, 'ip1', 0, 0, 'sending'),
      ('c', 'sent', 'img', 'stopped', 1, 512, 2, 'ip2', 0, 0, 'moved')`.execute(db);

  await sql`INSERT INTO move_sends (imp_id, peer_url, ticket, total_bytes, receipt, created_at)
    VALUES
      ('a', NULL, NULL, 1, NULL, 0),
      ('b', 'http://100.64.0.2:7070', 'ticket-b', 1, NULL, 0),
      ('c', 'http://100.64.0.2:7070', 'ticket-c', 1, '{}', 0)`.execute(db);

  await runMigrationsTo(db, '041_add_move_send_steps');

  const rows = await db
    .selectFrom('move_sends')
    .select(['imp_id', 'step', 'halted'])
    .orderBy('imp_id')
    .execute();

  expect(rows).toStrictEqual([
    { imp_id: 'a', step: 'prepared', halted: 0 },
    { imp_id: 'b', step: 'streaming', halted: 0 },
    { imp_id: 'c', step: 'sent', halted: 0 },
  ]);
});

test('#runMigrations gives each existing imp its image row’s digest in the image digest migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '043_merge_secret_kinds');

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('base', 'base', 'imp/base:latest', 'sha256:aaaa', 1, 0),
      ('tools', 'tools', 'imp/tools:latest', 'sha256:bbbb', 1, 0)`.execute(db);

  await sql`INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip,
    created_at, last_active_at)
    VALUES ('a', 'a', 'base', 'stopped', 1, 512, 0, 'ip0', 0, 0),
      ('b', 'b', 'tools', 'stopped', 1, 512, 1, 'ip1', 0, 0)`.execute(db);

  await runMigrations(db);

  const rows = await db.selectFrom('imps').select(['id', 'image_digest']).orderBy('id').execute();

  expect(rows).toStrictEqual([
    { id: 'a', image_digest: 'sha256:aaaa' },
    { id: 'b', image_digest: 'sha256:bbbb' },
  ]);
});

test('#runMigrations gives each existing imp no last request time in the last request migration', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '044_add_imp_image_digests');

  await sql`INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('base', 'base', 'imp/base:latest', 'sha256:aaaa', 1, 0)`.execute(db);

  await sql`INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip,
    created_at, last_active_at)
    VALUES ('a', 'a', 'base', 'stopped', 1, 512, 0, 'ip0', 0, 500)`.execute(db);

  await runMigrations(db);

  const imp = await readImpByName(db, 'a');

  expect({ lastActiveAt: imp?.lastActiveAt, lastRequestAt: imp?.lastRequestAt }).toStrictEqual({
    lastActiveAt: new Date(500),
    lastRequestAt: null,
  });
});

test('#runFeatureMigrations runs each migration of a feature once, in the order of the names', async () => {
  const db = createUnmigratedDatabase();

  const kites = {
    name: 'kites',
    migrations: {
      '002_add_colour': ['ALTER TABLE kites ADD COLUMN colour TEXT'],
      '001_create': ['CREATE TABLE kites (id TEXT)'],
    },
  };

  await runFeatureMigrations(db, [kites]);
  await runFeatureMigrations(db, [kites]);

  const columns = await sql`SELECT name FROM pragma_table_info('kites')`.execute(db);

  expect(readNames(columns.rows)).toStrictEqual(['id', 'colour']);
});

test('#runFeatureMigrations leaves no table behind for a feature with no migrations', async () => {
  const db = createUnmigratedDatabase();

  await runFeatureMigrations(db, [{ name: 'kites', migrations: {} }]);

  const tables = await sql`SELECT name FROM sqlite_master`.execute(db);

  expect(readNames(tables.rows)).toStrictEqual([]);
});
