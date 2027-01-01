import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '053_add_artifacts');

  const insertArtifact = (id: string, storageKey: string) =>
    sql`
      INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
      VALUES (${id}, 'image', ${storageKey}, 'ready', '["disk"]', 1, 1, 1)
    `.execute(db);

  return { db, insertArtifact };
}

test('it adds the artifact tables to a database that has the older ones, and moves no row', async () => {
  const old = createUnmigratedDatabase();

  await runMigrationsTo(old, '052_add_slot_leases');

  await sql`
    INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img-old', 'old', 'ubuntu:24.04', 'sha256:aaaa', 1024, 1)
  `.execute(old);

  await runMigrationsTo(old, '053_add_artifacts');

  const artifacts = await sql`SELECT count(*) AS total FROM artifacts`.execute(old);
  const images = await sql`SELECT count(*) AS total FROM images`.execute(old);

  expect([artifacts.rows, images.rows]).toStrictEqual([[{ total: 0 }], [{ total: 1 }]]);
});

test('it refuses a second artifact with the same storage key', async () => {
  const ctx = await setupTest();

  await ctx.insertArtifact('img-1', 'key-1');

  await expect(ctx.insertArtifact('img-2', 'key-1')).rejects.toThrow();
});

test('it refuses an artifact with no id', async () => {
  const ctx = await setupTest();

  const inserted = sql`
    INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
    VALUES (NULL, 'image', 'key-1', 'ready', '["disk"]', 1, 1, 1)
  `.execute(ctx.db);

  await expect(inserted).rejects.toThrow();
});

test.each([
  { name: 'text that is not JSON', parts: 'disk' },
  { name: 'JSON that is not an array', parts: '{"disk":1}' },
])('it refuses an artifact whose parts are $name', async (row) => {
  const ctx = await setupTest();

  const inserted = sql`
    INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
    VALUES ('img-1', 'image', 'key-1', 'ready', ${row.parts}, 1, 1, 1)
  `.execute(ctx.db);

  await expect(inserted).rejects.toThrow();
});

test('it refuses an artifact whose meta is not JSON', async () => {
  const ctx = await setupTest();

  const inserted = sql`
    INSERT INTO artifacts (id, kind, storage_key, state, parts, meta, size_bytes, created_at, last_used_at)
    VALUES ('img-1', 'image', 'key-1', 'ready', '["disk"]', '{broken', 1, 1, 1)
  `.execute(ctx.db);

  await expect(inserted).rejects.toThrow();
});

test('it accepts an artifact whose meta is JSON', async () => {
  const ctx = await setupTest();

  await sql`
    INSERT INTO artifacts (id, kind, storage_key, state, parts, meta, size_bytes, created_at, last_used_at)
    VALUES ('img-1', 'image', 'key-1', 'ready', '["disk"]', '{"ref":"ubuntu"}', 1, 1, 1)
  `.execute(ctx.db);

  const rows = await sql`SELECT meta FROM artifacts`.execute(ctx.db);

  expect(rows.rows).toStrictEqual([{ meta: '{"ref":"ubuntu"}' }]);
});

test('it refuses a second tag with the same scope and name', async () => {
  const ctx = await setupTest();

  await ctx.insertArtifact('img-1', 'key-1');
  await ctx.insertArtifact('img-2', 'key-2');

  await sql`INSERT INTO artifact_tags (scope, name, artifact_id) VALUES ('images', 'ubuntu', 'img-1')`.execute(
    ctx.db,
  );

  const repeated =
    sql`INSERT INTO artifact_tags (scope, name, artifact_id) VALUES ('images', 'ubuntu', 'img-2')`.execute(
      ctx.db,
    );

  await expect(repeated).rejects.toThrow();
});

test.each([{ scope: 'anything' }, { scope: 'imp:' }, { scope: 'imps:a' }, { scope: '' }])(
  'it refuses a tag in the scope "$scope"',
  async (row) => {
    const ctx = await setupTest();

    await ctx.insertArtifact('img-1', 'key-1');

    const inserted =
      sql`INSERT INTO artifact_tags (scope, name, artifact_id) VALUES (${row.scope}, 'x', 'img-1')`.execute(
        ctx.db,
      );

    await expect(inserted).rejects.toThrow();
  },
);

test.each([{ scope: 'images' }, { scope: 'boot' }, { scope: 'imp:imp-a' }])(
  'it accepts a tag in the scope $scope',
  async (row) => {
    const ctx = await setupTest();

    await ctx.insertArtifact('img-1', 'key-1');

    const inserted =
      sql`INSERT INTO artifact_tags (scope, name, artifact_id) VALUES (${row.scope}, 'x', 'img-1')`.execute(
        ctx.db,
      );

    await expect(inserted).resolves.toBeDefined();
  },
);

test('it refuses a holder that names no artifact', async () => {
  const ctx = await setupTest();

  const orphaned =
    sql`INSERT INTO artifact_holders (artifact_id, holder) VALUES ('img-9', 'imp:a')`.execute(
      ctx.db,
    );

  await expect(orphaned).rejects.toThrow();
});

test('it refuses a repeat of a holder', async () => {
  const ctx = await setupTest();

  await ctx.insertArtifact('img-1', 'key-1');

  await sql`INSERT INTO artifact_holders (artifact_id, holder) VALUES ('img-1', 'imp:a')`.execute(
    ctx.db,
  );

  const repeated =
    sql`INSERT INTO artifact_holders (artifact_id, holder) VALUES ('img-1', 'imp:a')`.execute(
      ctx.db,
    );

  await expect(repeated).rejects.toThrow();
});

test.each([{ holder: 'someone' }, { holder: 'imp:' }, { holder: 'op:x' }])(
  'it refuses the holder "$holder"',
  async (row) => {
    const ctx = await setupTest();

    await ctx.insertArtifact('img-1', 'key-1');

    const inserted =
      sql`INSERT INTO artifact_holders (artifact_id, holder) VALUES ('img-1', ${row.holder})`.execute(
        ctx.db,
      );

    await expect(inserted).rejects.toThrow();
  },
);

test('it refuses an artifact row that a tag still names', async () => {
  const ctx = await setupTest();

  await ctx.insertArtifact('img-1', 'key-1');

  await sql`INSERT INTO artifact_tags (scope, name, artifact_id) VALUES ('images', 'ubuntu', 'img-1')`.execute(
    ctx.db,
  );

  await expect(sql`DELETE FROM artifacts WHERE id = 'img-1'`.execute(ctx.db)).rejects.toThrow();
});
