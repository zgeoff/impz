import { expect, onTestFinished, test } from 'bun:test';
import { join } from 'node:path';
import { createTempDir } from '@zgeoff/testing/fs';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { readHostGuestArch } from '../../arch/read-host-guest-arch';
import { readImageArtifact, readImageByName } from '../create-image';
import { openDatabase } from '../open-database';
import type { ImpQueries } from '../open-database';
import { CORE_MIGRATIONS, runMigrationsTo } from '../run-migrations';

async function setupTest(path?: string) {
  const db = createUnmigratedDatabase(path);

  await runMigrationsTo(db, '084_label_file_holds');

  await runSql(
    db,
    `INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes,
        digest, source_digest, meta, created_at, last_used_at)
     VALUES
       ('named', 'image', 'named-key', 'ready', '["disk"]', 10, 'sha256:files', 'sha256:source',
        '{"ref":"oci/original:v1","arch":"arm64","receivedDigest":"sha256:received"}', 1, 1),
       ('unnamed', 'image', 'unnamed-key', 'ready', '["disk"]', 10, NULL, NULL,
        '{"ref":"oci/replaced:v1","arch":"x86_64"}', 1, 1),
       ('tag-only', 'image', 'tag-key', 'ready', '["disk"]', 10, NULL, NULL,
        '{"arch":"arm64"}', 1, 1),
       ('no-arch', 'image', 'no-arch-key', 'ready', '["disk"]', 10, NULL, NULL,
        '{"ref":"oci/legacy:v1"}', 1, 1),
       ('template', 'template', 'template-key', 'ready', '["disk"]', 10, NULL, NULL,
        '{"ref":"imp:saved","arch":"arm64","source":"imp"}', 1, 1)`,
  );

  await runSql(
    db,
    `INSERT INTO artifact_tags (scope, name, artifact_id, ref) VALUES
       ('images', 'named', 'named', 'oci/current:v2'),
       ('images', 'another-name', 'named', 'oci/mirror:v2'),
       ('images', 'tag-only', 'tag-only', 'oci/from-tag:v1'),
       ('images', 'another-tag', 'tag-only', 'oci/another-tag:v1')`,
  );

  await runSql(
    db,
    "INSERT INTO file_holds (artifact_id, holder) VALUES ('unnamed', 'imp:legacy-user')",
  );

  const readLegacy = async (connection: ImpQueries = db) => ({
    artifacts: await runSql(connection, 'SELECT * FROM artifacts ORDER BY id'),
    holds: await runSql(connection, 'SELECT * FROM file_holds ORDER BY artifact_id, holder, label'),
    tags: await runSql(connection, 'SELECT * FROM artifact_tags ORDER BY scope, name'),
  });

  const readMetadata = (connection: ImpQueries = db) =>
    connection.selectFrom('image_file_metadata').selectAll().orderBy('files_id').execute();

  const readMarkers = (connection: ImpQueries = db) =>
    runSql(
      connection,
      `SELECT name FROM kysely_migration
       WHERE name BETWEEN '085_add_artifact_arrivals' AND '086_add_image_file_metadata' ORDER BY name`,
    );

  return { db, readLegacy, readMetadata, readMarkers };
}

test.each([
  { path: 'direct', steps: ['086_add_image_file_metadata'] },
  { path: 'stepwise', steps: ['085_add_artifact_arrivals', '086_add_image_file_metadata'] },
])('it backfills named and unnamed image metadata on a $path upgrade', async (row) => {
  const ctx = await setupTest();
  const legacy = await ctx.readLegacy();

  for (const migration of row.steps) {
    await runMigrationsTo(ctx.db, migration);
  }

  const named = await readImageByName(ctx.db, 'named');
  const otherName = await readImageByName(ctx.db, 'another-name');
  const original = await readImageArtifact(ctx.db, 'named');
  const unnamed = await readImageArtifact(ctx.db, 'unnamed');

  expect({
    legacy: await ctx.readLegacy(),
    markers: await ctx.readMarkers(),
    metadata: await ctx.readMetadata(),
    readers: {
      named: named?.ref,
      otherName: otherName?.ref,
      originalRef: original?.ref,
      originalArch: original?.arch,
      receivedDigest: original?.receivedDigest,
      unnamedRef: unnamed?.ref,
      unnamedArch: unnamed?.arch,
    },
  }).toStrictEqual({
    legacy,
    markers: [{ name: '085_add_artifact_arrivals' }, { name: '086_add_image_file_metadata' }],
    metadata: [
      { files_id: 'named', ref: 'oci/original:v1', arch: 'arm64' },
      { files_id: 'unnamed', ref: 'oci/replaced:v1', arch: 'x86_64' },
    ],
    readers: {
      named: 'oci/current:v2',
      otherName: 'oci/mirror:v2',
      originalRef: 'oci/original:v1',
      originalArch: 'arm64',
      receivedDigest: 'sha256:received',
      unnamedRef: 'oci/replaced:v1',
      unnamedArch: 'x86_64',
    },
  });
});

test('it keeps legacy readers for missing image metadata pairs', async () => {
  const ctx = await setupTest();

  await runMigrationsTo(ctx.db, '086_add_image_file_metadata');

  const onlyTag = await readImageByName(ctx.db, 'tag-only');
  const unnamedRef = await readImageArtifact(ctx.db, 'tag-only');
  const noArch = await readImageArtifact(ctx.db, 'no-arch');
  const template = await readImageArtifact(ctx.db, 'template');
  const metadata = await ctx.readMetadata();

  expect({
    tag: onlyTag?.ref,
    unrecordedRef: unnamedRef?.ref,
    unrecordedArch: noArch?.arch,
    templateSource: template?.source,
    backfilled: metadata.map((entry) => entry.files_id),
  }).toStrictEqual({
    tag: 'oci/from-tag:v1',
    unrecordedRef: '',
    unrecordedArch: readHostGuestArch(),
    templateSource: 'imp',
    backfilled: ['named', 'unnamed'],
  });
});

test.each([
  { problem: 'an invalid ref', meta: '{"ref":42,"arch":"arm64"}' },
  { problem: 'an unsupported architecture', meta: '{"ref":"oci/saved:v1","arch":"amd64"}' },
  {
    problem: 'an invalid final duplicate ref',
    meta: '{"ref":"oci/first:v1","ref":42,"arch":"arm64"}',
  },
  { problem: 'a non-object metadata record', meta: '[]' },
])('it refuses startup and preserves a migration 085 image with $problem', async (row) => {
  const directory = createTempDir('imp-invalid-image-metadata-');
  const path = join(directory.path, 'imp.sqlite');

  const ctx = await setupTest(path);

  await runMigrationsTo(ctx.db, '085_add_artifact_arrivals');
  await runSql(ctx.db, "UPDATE artifacts SET meta = ? WHERE id = 'named'", [row.meta]);

  const legacy = await ctx.readLegacy();

  await expect(openDatabase(path, Date.now)).rejects.toThrow(
    'image artifact named has invalid or ambiguous ref or architecture metadata',
  );

  expect({ legacy: await ctx.readLegacy(), history: await ctx.readMarkers() }).toStrictEqual({
    legacy,
    history: [{ name: '085_add_artifact_arrivals' }],
  });
});

test.each([
  {
    meta: '{"ref":"oci/first:v1","ref":"oci/last:v1","arch":"arm64","receivedDigest":"sha256:received"}',
    ref: 'oci/last:v1',
    arch: 'arm64',
    receivedDigest: 'sha256:received',
  },
  {
    meta: '{"ref":"oci/saved:v1","arch":"unknown","arch":"x86_64"}',
    ref: 'oci/saved:v1',
    arch: 'x86_64',
    receivedDigest: null,
  },
])(
  'it starts with the legacy ref and architecture when image metadata repeats a key ($arch)',
  async (row) => {
    const directory = createTempDir('imp-image-legacy-metadata-');
    const path = join(directory.path, 'imp.sqlite');

    const ctx = await setupTest(path);

    await runMigrationsTo(ctx.db, '085_add_artifact_arrivals');
    await runSql(ctx.db, "UPDATE artifacts SET meta = ? WHERE id = 'named'", [row.meta]);

    const legacy = await ctx.readLegacy();
    const upgraded = await openDatabase(path, Date.now);

    onTestFinished(() => upgraded.destroy());

    const image = await readImageArtifact(upgraded, 'named');
    const name = await readImageByName(upgraded, 'named');
    const saved = await ctx.readMetadata(upgraded);

    expect({
      ref: image?.ref,
      arch: image?.arch,
      digest: image?.digest,
      receivedDigest: image?.receivedDigest,
      storageKey: image?.storageKey,
      namedRef: name?.ref,
      namedArch: name?.arch,
      history: await ctx.readMarkers(upgraded),
      backfill: saved.map((entry) => entry.files_id),
      rows: await ctx.readLegacy(upgraded),
    }).toStrictEqual({
      ref: row.ref,
      arch: row.arch,
      digest: 'sha256:source',
      receivedDigest: row.receivedDigest,
      storageKey: 'named-key',
      namedRef: 'oci/current:v2',
      namedArch: row.arch,
      history: [{ name: '085_add_artifact_arrivals' }, { name: '086_add_image_file_metadata' }],
      backfill: ['unnamed'],
      rows: legacy,
    });
  },
);

test.each([
  { cut: 'marker', committed: 0 },
  { cut: 'commit', committed: 1 },
])('it recovers the 086 metadata backfill after SQLite loses its $cut reply', async (row) => {
  const directory = createTempDir('imp-image-metadata-');
  const path = join(directory.path, 'imp.sqlite');
  const directPath = join(directory.path, 'direct.sqlite');
  const migration = '086_add_image_file_metadata';

  const fixture = join(
    import.meta.dir,
    '../../../test-utils/platform/run-arrival-migration-cut.ts',
  );

  const ctx = await setupTest(path);

  await runSql(ctx.db, 'VACUUM INTO ?', [directPath]);

  const cut = Bun.spawnSync([process.execPath, fixture, path, row.cut, migration], {
    timeout: 3000,
  });

  const tables = await runSql(
    ctx.db,
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'image_file_metadata'",
  );

  const markers = await ctx.readMarkers();

  expect({
    status: cut.exitCode,
    output: cut.stdout.toString().trim(),
    markers: markers.length,
    tables: tables.length,
  }).toStrictEqual({
    status: 1,
    output: `worker exited after ${row.cut}`,
    markers: 2 * row.committed,
    tables: row.committed,
  });

  const migrations = Object.fromEntries(
    Object.entries(CORE_MIGRATIONS).filter(([name]) => name <= migration),
  );

  const direct = await openDatabase(directPath, Date.now, undefined, migrations);

  onTestFinished(() => direct.destroy());

  const retried = await openDatabase(path, Date.now, undefined, migrations);

  onTestFinished(() => retried.destroy());

  expect({
    legacy: await ctx.readLegacy(retried),
    metadata: await ctx.readMetadata(retried),
    markers: await ctx.readMarkers(retried),
  }).toStrictEqual({
    legacy: await ctx.readLegacy(direct),
    metadata: await ctx.readMetadata(direct),
    markers: await ctx.readMarkers(direct),
  });
});
