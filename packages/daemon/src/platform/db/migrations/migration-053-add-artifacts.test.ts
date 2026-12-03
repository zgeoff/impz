import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runMigrations, runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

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

  await runMigrations(old);

  const artifacts = await sql`SELECT count(*) AS total FROM artifacts`.execute(old);
  const images = await sql`SELECT count(*) AS total FROM images`.execute(old);

  expect([artifacts.rows, images.rows]).toStrictEqual([[{ total: 0 }], [{ total: 1 }]]);
});

test('it refuses a second artifact with the same storage key', async () => {
  const ctx = await setupTest();

  await ctx.insertArtifact('img-1', 'key-1');

  expect(ctx.insertArtifact('img-2', 'key-1')).rejects.toThrow();
});

test('it refuses a second tag with the same scope and name', async () => {
  const ctx = await setupTest();

  await ctx.insertArtifact('img-1', 'key-1');
  await ctx.insertArtifact('img-2', 'key-2');

  await sql`INSERT INTO artifact_tags (scope, name, artifact_id) VALUES ('images', 'ubuntu', 'img-1')`.execute(
    ctx.db,
  );

  expect(
    sql`INSERT INTO artifact_tags (scope, name, artifact_id) VALUES ('images', 'ubuntu', 'img-2')`.execute(
      ctx.db,
    ),
  ).rejects.toThrow();
});

test('it refuses a holder that names no artifact, and a repeat of one that does', async () => {
  const ctx = await setupTest();

  await ctx.insertArtifact('img-1', 'key-1');

  await sql`INSERT INTO artifact_holders (artifact_id, holder) VALUES ('img-1', 'imp:a')`.execute(
    ctx.db,
  );

  const repeated =
    sql`INSERT INTO artifact_holders (artifact_id, holder) VALUES ('img-1', 'imp:a')`.execute(
      ctx.db,
    );

  const orphaned =
    sql`INSERT INTO artifact_holders (artifact_id, holder) VALUES ('img-9', 'imp:a')`.execute(
      ctx.db,
    );

  const settled = await Promise.allSettled([repeated, orphaned]);

  expect(settled).toSatisfyAll(
    (result: PromiseSettledResult<unknown>) => result.status === 'rejected',
  );
});

test('it refuses an artifact row that a tag still names', async () => {
  const ctx = await setupTest();

  await ctx.insertArtifact('img-1', 'key-1');

  await sql`INSERT INTO artifact_tags (scope, name, artifact_id) VALUES ('images', 'ubuntu', 'img-1')`.execute(
    ctx.db,
  );

  expect(sql`DELETE FROM artifacts WHERE id = 'img-1'`.execute(ctx.db)).rejects.toThrow();
});
