import { expect, test } from 'bun:test';
import { createArtifactRetention } from '../../../core/files/artifacts/create-artifact-retention';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { MIGRATIONS, runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '083_add_imp_claim');

  await runSql(
    db,
    `INSERT INTO artifacts (id, kind, parent_id, storage_key, source_digest, digest, state, parts,
        size_bytes, created_at, last_used_at)
     VALUES ('img', 'image', NULL, 'disk/image', 'source', 'digest', 'ready', '["disk"]', 10, 1, 1),
       ('base', 'checkpoint', NULL, 'disk/base', NULL, NULL, 'ready', '["disk"]', 10, 2, 2),
       ('child', 'checkpoint', 'base', 'disk/child', NULL, NULL, 'ready', '["disk"]', 10, 3, 3),
       ('sleep', 'sleep', NULL, 'disk/sleep', NULL, NULL, 'ready', '["disk"]', 10, 4, 4),
       ('boot', 'boot-template', NULL, 'disk/boot', NULL, NULL, 'ready', '["disk"]', 10, 5, 5)`,
  );

  await runSql(
    db,
    `INSERT INTO artifact_tags (scope, name, artifact_id, alias_of, ref, created_at)
     VALUES ('images', 'base', 'img', NULL, 'oci/base', 1),
       ('images', 'latest', 'img', 'base', NULL, 2),
       ('imp:ash', '', 'child', NULL, NULL, NULL),
       ('imp:ash', 'sleep', 'sleep', NULL, NULL, NULL),
       ('boot', 'warm', 'boot', NULL, NULL, NULL)`,
  );

  await runSql(
    db,
    `INSERT INTO artifact_holders (artifact_id, holder)
     VALUES ('child', 'imp:ash'), ('child', 'pin:owner'), ('base', 'artifact:child'),
       ('base', 'imp:fork:disk')`,
  );

  const readFiles = () => runSql(db, 'SELECT * FROM artifacts ORDER BY id');
  const readTags = () => runSql(db, 'SELECT * FROM artifact_tags ORDER BY scope, name');

  const readHolders = () =>
    runSql(db, 'SELECT * FROM artifact_holders ORDER BY artifact_id, holder');

  const readState = async () => ({
    files: await readFiles(),
    tags: await readTags(),
    holders: await readHolders(),
    schema: await runSql(db, 'SELECT type, name, sql FROM sqlite_schema ORDER BY type, name'),
    history: await runSql(db, 'SELECT name FROM kysely_migration ORDER BY name'),
  });

  const upgrade = () => runMigrationsTo(db, '084_label_file_holds');

  return { db, readFiles, readTags, readHolders, readState, upgrade };
}

test('it preserves file rows and projects every migrated hold through its old reader', async () => {
  const ctx = await setupTest();
  const files = await ctx.readFiles();
  const tags = await ctx.readTags();
  const holders = await ctx.readHolders();

  await ctx.upgrade();

  expect({
    files: await ctx.readFiles(),
    tags: await ctx.readTags(),
    holders: await ctx.readHolders(),
    count: await runSql(ctx.db, 'SELECT count(*) AS count FROM file_holds'),
  }).toStrictEqual({ files, tags, holders, count: [{ count: 9 }] });
});

test.each(['BEFORE', 'AFTER'])(
  'it rolls back an interruption %s the marker and retries to the direct-upgrade state',
  async (timing) => {
    const ctx = await setupTest();
    const direct = await setupTest();

    await direct.upgrade();

    await runSql(
      ctx.db,
      `CREATE TRIGGER blocked ${timing} INSERT ON kysely_migration
         WHEN NEW.name = '084_label_file_holds'
         BEGIN SELECT RAISE(ABORT, 'blocked marker'); END`,
    );

    const before = await ctx.readState();

    await expect(ctx.upgrade()).rejects.toThrow('blocked marker');

    const interrupted = await ctx.readState();

    expect(interrupted).toStrictEqual(before);

    await runSql(ctx.db, 'DROP TRIGGER blocked');

    await ctx.upgrade();

    const retried = await ctx.readState();
    const expected = await direct.readState();

    expect(retried).toStrictEqual(expected);
  },
);

test('it names a dangling tag and leaves the existing database intact', async () => {
  const ctx = await setupTest();

  await runSql(ctx.db, 'PRAGMA foreign_keys = OFF');

  await runSql(
    ctx.db,
    "INSERT INTO artifact_tags (scope, name, artifact_id) VALUES ('images', 'lost', 'missing')",
  );

  await runSql(ctx.db, 'PRAGMA foreign_keys = ON');

  const before = await ctx.readState();

  await expect(ctx.upgrade()).rejects.toThrow('artifact missing has an unmappable tag images/lost');

  const unchanged = await ctx.readState();

  expect(unchanged).toStrictEqual(before);
});

test('it rejects 084 before writing when the registry ends at 083', async () => {
  const ctx = await setupTest();

  await ctx.upgrade();

  const before = await ctx.readState();

  const older = Object.fromEntries(
    Object.entries(MIGRATIONS).filter(([name]) => name < '084_label_file_holds'),
  );

  await expect(runMigrationsTo(ctx.db, '083_add_imp_claim', older)).rejects.toThrow(
    "the database is at migration 084_label_file_holds, newer than this impd's last, 083_add_imp_claim",
  );

  const unchanged = await ctx.readState();

  expect(unchanged).toStrictEqual(before);
});

test('it selects the same file IDs and storage keys on successive passes after upgrading', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.db,
    `INSERT INTO artifacts (id, kind, parent_id, storage_key, state, parts, size_bytes,
        created_at, last_used_at)
     VALUES ('loose-base', 'checkpoint', NULL, 'disk/loose-base', 'ready', '["disk"]', 10, 6, 6),
       ('loose-child', 'checkpoint', 'loose-base', 'disk/loose-child', 'ready', '["disk"]', 10, 7, 7),
       ('retiring', 'checkpoint', NULL, 'disk/retiring', 'removing', '["disk"]', 10, 8, 8),
       ('pinned', 'checkpoint', NULL, 'disk/pinned', 'ready', '["disk"]', 10, 9, 9),
       ('fork-base', 'checkpoint', NULL, 'disk/fork-base', 'ready', '["disk"]', 10, 10, 10)`,
  );

  await runSql(
    ctx.db,
    `INSERT INTO artifact_holders (artifact_id, holder)
     VALUES ('pinned', 'pin:owner'), ('fork-base', 'imp:fork:disk'),
       ('loose-base', 'artifact:loose-child')`,
  );

  const firstPass = await runSql(
    ctx.db,
    `SELECT id, storage_key FROM artifacts
     WHERE (state = 'removing' OR (
       state = 'ready'
       AND NOT EXISTS (SELECT 1 FROM artifact_tags WHERE artifact_id = artifacts.id)
       AND NOT EXISTS (SELECT 1 FROM artifact_holders WHERE artifact_id = artifacts.id)
     ))
     AND NOT EXISTS (SELECT 1 FROM artifacts child WHERE child.parent_id = artifacts.id)
     ORDER BY created_at DESC, id DESC`,
  );

  await ctx.upgrade();

  const removedKeys: string[] = [];

  const retention = createArtifactRetention({
    db: ctx.db,
    storage: {
      removeArtifact: (key) => {
        removedKeys.push(key);

        return Promise.resolve();
      },
    },
  });

  const context = {
    signal: new AbortController().signal,
    log: { warning: () => {} },
    startOperation: () => Promise.reject(new Error('retention does not start operations')),
  };

  const readIDs = async () => {
    const rows = await ctx.db.selectFrom('artifacts').select('id').orderBy('id').execute();

    return rows.map((row) => row.id);
  };

  await retention.reconcile(context);

  const afterFirst = { keys: [...removedKeys], remaining: await readIDs() };

  await retention.reconcile(context);

  expect({ firstPass, afterFirst, keys: removedKeys, remaining: await readIDs() }).toStrictEqual({
    firstPass: [
      { id: 'retiring', storage_key: 'disk/retiring' },
      { id: 'loose-child', storage_key: 'disk/loose-child' },
    ],
    afterFirst: {
      keys: ['disk/retiring', 'disk/loose-child'],
      remaining: ['base', 'boot', 'child', 'fork-base', 'img', 'loose-base', 'pinned', 'sleep'],
    },
    keys: ['disk/retiring', 'disk/loose-child', 'disk/loose-base'],
    remaining: ['base', 'boot', 'child', 'fork-base', 'img', 'pinned', 'sleep'],
  });
});
