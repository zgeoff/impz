import { expect, onTestFinished, test } from 'bun:test';
import { join } from 'node:path';
import { createTempDir } from '@zgeoff/testing/fs';
import { openImpDatabase } from '../../../core/events/open-imp-database';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { readHostGuestArch } from '../../arch/read-host-guest-arch';
import type { ImpQueries } from '../open-database';
import { CORE_MIGRATIONS, runMigrationsTo } from '../run-migrations';

async function setupTest(path?: string) {
  const db = createUnmigratedDatabase(path);

  await runMigrationsTo(db, '090_claim_image_builders');

  const readRows = async (connection: ImpQueries = db) => ({
    files: await runSql(connection, 'SELECT * FROM image_file_metadata ORDER BY files_id'),
    names: await runSql(connection, 'SELECT * FROM image_names ORDER BY name'),
    aliases: await runSql(connection, 'SELECT * FROM image_aliases ORDER BY alias'),
    holds: await runSql(
      connection,
      'SELECT artifact_id, holder, label FROM file_holds ORDER BY artifact_id, holder, label',
    ),
  });

  return {
    db,
    migrate: () => runMigrationsTo(db, '091_give_images_rows'),
    readRows,
    readVersion: () => runSql(db, 'SELECT max(name) AS name FROM kysely_migration'),
    writeFiles: (id: string, kind: string, meta: string | null, sourceDigest: string | null) =>
      runSql(
        db,
        `INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, source_digest,
           meta, created_at, last_used_at)
         VALUES (?, ?, ? || '-key', 'ready', '["disk"]', 10, ?, ?, 100, 200)`,
        [id, kind, id, sourceDigest, meta],
      ),
    writeName: (name: string, filesID: string, ref: string | null, createdAt: number | null) =>
      runSql(
        db,
        "INSERT INTO file_holds (artifact_id, holder, label, ref, created_at) VALUES (?, 'images', ?, ?, ?)",
        [filesID, name, ref, createdAt],
      ),
    writeAlias: (alias: string, name: string, filesID: string) =>
      runSql(
        db,
        "INSERT INTO file_holds (artifact_id, holder, label, alias_of, created_at) VALUES (?, 'images', ?, ?, 7)",
        [filesID, alias, name],
      ),
    writeHold: (filesID: string, holder: string) =>
      runSql(db, 'INSERT INTO file_holds (artifact_id, holder) VALUES (?, ?)', [filesID, holder]),
    writeImps: (values: string) =>
      runSql(
        db,
        `INSERT INTO imps (id, name, project, created_at, slot, ip, state, vcpus, memory_mib,
           last_active_at)
         SELECT column1, column2, column3, column4, column5, '10.66.0.' || column5, 'stopped', 1,
           256, 1
         FROM (VALUES ${values})`,
      ),
  };
}

test('it keeps every name, alias, pin and hold of an image', async () => {
  const ctx = await setupTest();

  await ctx.writeFiles(
    'web',
    'image',
    '{"ref":"oci/web:v1","arch":"arm64","receivedDigest":"sha256:received"}',
    'sha256:web',
  );

  await runSql(
    ctx.db,
    "INSERT INTO image_file_metadata (files_id, ref, arch) VALUES ('web', 'oci/web:v2', 'x86_64')",
  );

  await ctx.writeName('web', 'web', 'oci/web:v3', 5);
  await ctx.writeName('web-again', 'web', 'oci/mirror:v3', 6);
  await ctx.writeAlias('stable', 'web', 'web');
  await ctx.writeHold('web', 'pin:owner');
  await ctx.writeHold('web', 'imp:i_1');
  await ctx.migrate();

  const rows = await ctx.readRows();

  expect(rows).toStrictEqual({
    files: [
      {
        files_id: 'web',
        ref: 'oci/web:v2',
        arch: 'x86_64',
        digest: 'sha256:web',
        received_digest: 'sha256:received',
        source_imp_id: null,
        last_used_at: 200,
      },
    ],
    names: [
      { name: 'web', ref: 'oci/web:v3', created_at: 5 },
      { name: 'web-again', ref: 'oci/mirror:v3', created_at: 6 },
    ],
    aliases: [{ alias: 'stable', name: 'web' }],
    holds: [
      { artifact_id: 'web', holder: 'images', label: 'web' },
      { artifact_id: 'web', holder: 'images', label: 'web-again' },
      { artifact_id: 'web', holder: 'imp:i_1', label: null },
      { artifact_id: 'web', holder: 'pin:owner', label: null },
    ],
  });
});

test('it takes what an old image never recorded from its files and the host', async () => {
  const ctx = await setupTest();

  await ctx.writeFiles('bare', 'image', null, null);
  await ctx.writeName('bare', 'bare', null, null);
  await ctx.migrate();

  const rows = await ctx.readRows();

  expect({ files: rows.files, names: rows.names }).toStrictEqual({
    files: [
      {
        files_id: 'bare',
        ref: '',
        arch: readHostGuestArch(),
        digest: 'bare-key',
        received_digest: null,
        source_imp_id: null,
        last_used_at: 200,
      },
    ],
    names: [{ name: 'bare', ref: '', created_at: 100 }],
  });
});

test('it gives no row to files that are no image', async () => {
  const ctx = await setupTest();

  await ctx.writeFiles('cp-1', 'checkpoint', null, null);
  await ctx.writeHold('cp-1', 'imp:i_1');
  await ctx.migrate();

  const rows = await ctx.readRows();

  expect(rows.files).toStrictEqual([]);
});

test.each([
  {
    source: 'the recorded ID',
    meta: '{"sourceImp":"dev","sourceImpID":"i_recorded"}',
    expected: 'i_recorded',
  },
  { source: 'the imp of that name', meta: '{"sourceImp":"dev"}', expected: 'i_dev' },
  { source: 'nothing for an imp made later', meta: '{"sourceImp":"late"}', expected: null },
  { source: 'nothing for an imp of a project', meta: '{"sourceImp":"shop"}', expected: null },
  { source: 'nothing for a name no imp has', meta: '{"sourceImp":"gone"}', expected: null },
])('it gives a template $source as its source', async (row) => {
  const ctx = await setupTest();

  await ctx.writeImps(`
    ('i_dev', 'dev', NULL, 50, 2),
    ('i_late', 'late', NULL, 150, 3),
    ('i_shop', 'shop', 'store', 50, 4)
  `);

  await ctx.writeFiles('tpl', 'template', row.meta, 'imp-1');
  await ctx.migrate();

  const sources = await runSql(ctx.db, 'SELECT source_imp_id FROM image_file_metadata');

  expect(sources).toStrictEqual([{ source_imp_id: row.expected }]);
});

test('it stops at an alias whose name is gone, and names the alias', async () => {
  const ctx = await setupTest();

  await ctx.writeFiles('web', 'image', null, null);
  await ctx.writeAlias('stable', 'web', 'web');

  await expect(ctx.migrate()).rejects.toThrow(
    'the image name stable points at web, which is no name of its files',
  );

  const version = await ctx.readVersion();

  expect(version).toStrictEqual([{ name: '090_claim_image_builders' }]);
});

test('it stops at an alias on other files than its name, and names the alias', async () => {
  const ctx = await setupTest();

  await ctx.writeFiles('web', 'image', null, null);
  await ctx.writeFiles('older', 'image', null, null);
  await ctx.writeName('web', 'web', null, null);
  await ctx.writeAlias('stable', 'web', 'older');

  await expect(ctx.migrate()).rejects.toThrow(
    'the image name stable points at web, which is no name of its files',
  );

  const version = await ctx.readVersion();

  expect(version).toStrictEqual([{ name: '090_claim_image_builders' }]);
});

test('it stops at an image name on files that are no image, and names both', async () => {
  const ctx = await setupTest();

  await ctx.writeFiles('cp-1', 'checkpoint', null, null);
  await ctx.writeName('web', 'cp-1', null, null);

  await expect(ctx.migrate()).rejects.toThrow(
    'the image name web names files that are no image: cp-1',
  );

  const version = await ctx.readVersion();

  expect(version).toStrictEqual([{ name: '090_claim_image_builders' }]);
});

test('it stops at an image whose metadata impd cannot read, and names the files', async () => {
  const ctx = await setupTest();

  await ctx.writeFiles('web', 'image', '{"receivedDigest":42}', null);

  await expect(ctx.migrate()).rejects.toThrow('image files web have metadata');

  const version = await ctx.readVersion();

  expect(version).toStrictEqual([{ name: '090_claim_image_builders' }]);
});

test.each([
  { cut: 'marker', last: '090_claim_image_builders' },
  { cut: 'commit', last: '091_give_images_rows' },
])('it ends on the same rows after SQLite loses its $cut reply', async (row) => {
  const directory = createTempDir('imp-image-rows-');
  const path = join(directory.path, 'imp.sqlite');
  const directPath = join(directory.path, 'direct.sqlite');

  const fixture = join(
    import.meta.dir,
    '../../../test-utils/platform/run-arrival-migration-cut.ts',
  );

  const ctx = await setupTest(path);

  await ctx.writeFiles('web', 'image', '{"ref":"oci/web:v1","arch":"arm64"}', 'sha256:web');
  await ctx.writeName('web', 'web', 'oci/web:v2', 5);
  await ctx.writeAlias('stable', 'web', 'web');
  await ctx.writeHold('web', 'pin:owner');

  await runSql(ctx.db, 'VACUUM INTO ?', [directPath]);

  const cut = Bun.spawnSync([process.execPath, fixture, path, row.cut, '091_give_images_rows'], {
    timeout: 3000,
  });

  const version = await ctx.readVersion();

  expect({ output: cut.stdout.toString().trim(), version }).toStrictEqual({
    output: `worker exited after ${row.cut}`,
    version: [{ name: row.last }],
  });

  const migrations = Object.fromEntries(
    Object.entries(CORE_MIGRATIONS).filter(([name]) => name <= '091_give_images_rows'),
  );

  const direct = await openImpDatabase(directPath, Date.now, undefined, migrations);

  onTestFinished(() => direct.destroy());

  const retried = await openImpDatabase(path, Date.now, undefined, migrations);

  onTestFinished(() => retried.destroy());

  const expected = await ctx.readRows(direct);
  const rows = await ctx.readRows(retried);

  expect(rows).toStrictEqual(expected);
});
