import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { isArtifactHolder } from '../../../core/files/artifacts/is-artifact-holder';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '064_add_set_holders_and_move_disks');

  const insertArtifact = (id: string, kind: string) =>
    sql`
      INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
      VALUES (${id}, ${kind}, ${id}, 'ready', '["disk"]', 1, 1, 1)
    `.execute(db);

  const insertHolder = (artifactId: string, holder: string) =>
    sql`INSERT INTO artifact_holders (artifact_id, holder) VALUES (${artifactId}, ${holder})`.execute(
      db,
    );

  return { db, insertArtifact, insertHolder };
}

test('it keeps every artifact, tag and holder of a database that has the older tables', async () => {
  const old = createUnmigratedDatabase();

  await runMigrationsTo(old, '063_add_imp_memory_fork_pending');

  await sql`
    INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
    VALUES ('img-parent', 'image', 'img-parent', 'ready', '["disk"]', 1, 1, 1)
  `.execute(old);

  await sql`
    INSERT INTO artifacts (id, kind, parent_id, storage_key, state, parts, size_bytes, created_at,
      last_used_at, seal_failures, seal_deferred)
    VALUES ('img-child', 'image', 'img-parent', 'img-child', 'ready', '["disk"]', 1, 1, 1, 2, 1)
  `.execute(old);

  await sql`INSERT INTO artifact_tags (scope, name, artifact_id) VALUES ('images', 'base', 'img-child')`.execute(
    old,
  );

  await sql`
    INSERT INTO artifact_holders (artifact_id, holder)
    VALUES ('img-parent', 'artifact:img-child'), ('img-child', 'pin:keep')
  `.execute(old);

  await runMigrationsTo(old, '064_add_set_holders_and_move_disks');

  const artifacts = await sql`
    SELECT id, parent_id, seal_failures, seal_deferred FROM artifacts ORDER BY id
  `.execute(old);

  const tags = await sql`SELECT scope, name, artifact_id FROM artifact_tags`.execute(old);

  const holders = await sql`
    SELECT artifact_id, holder FROM artifact_holders ORDER BY artifact_id
  `.execute(old);

  const violations = await sql`PRAGMA foreign_key_check`.execute(old);

  expect({
    artifacts: artifacts.rows,
    tags: tags.rows,
    holders: holders.rows,
    violations: violations.rows,
  }).toStrictEqual({
    artifacts: [
      { id: 'img-child', parent_id: 'img-parent', seal_failures: 2, seal_deferred: 1 },
      { id: 'img-parent', parent_id: null, seal_failures: 0, seal_deferred: 0 },
    ],
    tags: [{ scope: 'images', name: 'base', artifact_id: 'img-child' }],
    holders: [
      { artifact_id: 'img-child', holder: 'pin:keep' },
      { artifact_id: 'img-parent', holder: 'artifact:img-child' },
    ],
    violations: [],
  });
});

test('it keeps two holders that differ only in a printable character as two rows', async () => {
  const old = createUnmigratedDatabase();

  await runMigrationsTo(old, '063_add_imp_memory_fork_pending');

  await sql`
    INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
    VALUES ('img-1', 'image', 'img-1', 'ready', '["disk"]', 1, 1, 1)
  `.execute(old);

  await sql`
    INSERT INTO artifact_holders (artifact_id, holder)
    VALUES ('img-1', 'pin:keep_this'), ('img-1', 'pin:keep-this')
  `.execute(old);

  await runMigrationsTo(old, '064_add_set_holders_and_move_disks');

  const holders = await sql`
    SELECT artifact_id, holder FROM artifact_holders ORDER BY holder
  `.execute(old);

  expect(holders.rows).toStrictEqual([
    { artifact_id: 'img-1', holder: 'pin:keep-this' },
    { artifact_id: 'img-1', holder: 'pin:keep_this' },
  ]);
});

test.each([
  { name: 'a newline', holder: 'pin:keep\nthis', shown: String.raw`"pin:keep\u000athis"` },
  { name: 'a NUL', holder: 'pin:keep\0this', shown: String.raw`"pin:keep\u0000this"` },
  { name: 'a C1 control', holder: 'pin:keep\u0085this', shown: String.raw`"pin:keep\u0085this"` },
])(
  'it fails on a holder with $name, naming the artifact and the escaped holder, and leaves the row',
  async (row) => {
    const old = createUnmigratedDatabase();

    await runMigrationsTo(old, '063_add_imp_memory_fork_pending');

    await sql`
      INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
      VALUES ('img-1', 'image', 'img-1', 'ready', '["disk"]', 1, 1, 1)
    `.execute(old);

    await sql`
      INSERT INTO artifact_holders (artifact_id, holder) VALUES ('img-1', ${row.holder})
    `.execute(old);

    const migrating = runMigrationsTo(old, '064_add_set_holders_and_move_disks');

    await expect(migrating).rejects.toThrow(`artifact img-1 has the holder ${row.shown}`);

    const holders = await sql`
      SELECT artifact_id, hex(holder) AS holder_hex FROM artifact_holders
    `.execute(old);

    expect(holders.rows).toStrictEqual([
      { artifact_id: 'img-1', holder_hex: Buffer.from(row.holder).toString('hex').toUpperCase() },
    ]);
  },
);

test('it accepts a set holder and a move-disk artifact', async () => {
  const ctx = await setupTest();

  await ctx.insertArtifact('md-1', 'move-disk');
  await ctx.insertHolder('md-1', 'set:move/t1');

  const holders = await sql`SELECT holder FROM artifact_holders`.execute(ctx.db);

  expect(holders.rows).toStrictEqual([{ holder: 'set:move/t1' }]);
});

test.each(['owner:t1', 'set:', 'sets:t1'])('it refuses the holder "%s"', async (holder) => {
  const ctx = await setupTest();

  await ctx.insertArtifact('img-1', 'image');

  await expect(ctx.insertHolder('img-1', holder)).rejects.toThrow();
});

test.each([
  { name: 'a set name', holder: 'set:move/t1' },
  { name: 'a name with a letter past ASCII', holder: 'set:move/é' },
  { name: 'a name with a space', holder: 'pin:keep this' },
  { name: 'an empty name', holder: 'set:' },
  { name: 'a lone NUL', holder: 'set:\0' },
  { name: 'a NUL inside', holder: 'set:move\0t1' },
  { name: 'a newline', holder: 'set:move\nt1' },
  { name: 'a SOH', holder: 'set:move\u0001t1' },
  { name: 'a DEL', holder: 'set:move\u007Ft1' },
  { name: 'a C1 control', holder: 'set:move\u0085t1' },
  { name: 'an unknown kind', holder: 'owner:t1' },
])('it stores a holder with $name exactly when isArtifactHolder accepts it', async (row) => {
  const ctx = await setupTest();

  await ctx.insertArtifact('img-1', 'image');

  const [inserted] = await Promise.allSettled([ctx.insertHolder('img-1', row.holder)]);

  expect(inserted.status === 'fulfilled').toBe(isArtifactHolder(row.holder));
});

test('it refuses an artifact of an unknown kind', async () => {
  const ctx = await setupTest();

  await expect(ctx.insertArtifact('xx-1', 'move')).rejects.toThrow();
});

test('it refuses a holder for an artifact that does not exist', async () => {
  const ctx = await setupTest();

  await expect(ctx.insertHolder('img-missing', 'set:move/t1')).rejects.toThrow();
});
