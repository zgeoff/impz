import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import * as z from 'zod';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runMigrations, runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '056_drop_imp_spent_memory');

  await sql`
    INSERT INTO images (id, name, ref, digest, size_bytes, created_at, arch)
    VALUES ('img-old', 'old', 'ubuntu:24.04', 'sha256:aaaa', 1024, 1, 'x86_64')
  `.execute(db);

  const insertImp = (slot: number) =>
    sql`
      INSERT INTO imps
        (id, name, image_id, image_digest, state, vcpus, memory_mib, slot, ip, created_at,
         last_active_at, jail_uid)
      VALUES
        (${`imp-${String(slot)}`}, ${`dev-${String(slot)}`}, 'img-old', 'sha256:aaaa',
         'sleeping', 1, 256, ${slot}, ${`10.66.0.${String(slot + 1)}`}, 1, 1, ${900_000 + slot})
    `.execute(db);

  const readNames = async (query: ReturnType<typeof sql>) => {
    const result = await query.execute(db);

    return z
      .array(z.object({ name: z.string() }))
      .parse(result.rows)
      .map((row) => row.name)
      .toSorted();
  };

  return {
    db,
    insertImp,
    readIndexes: () =>
      readNames(sql`SELECT name FROM pragma_index_list('imps') WHERE origin <> 'pk'`),
    readForeignKeyTables: () =>
      readNames(sql`
        SELECT m.name AS name FROM sqlite_master m, pragma_foreign_key_list(m.name) f
        WHERE m.type = 'table' AND f."table" = 'imps'
      `),
  };
}

test('it keeps every imp row, with no owner, no project and no labels', async () => {
  const ctx = await setupTest();

  await ctx.insertImp(1);
  await ctx.insertImp(2);

  await runMigrations(ctx.db);

  const result = await sql`
    SELECT id, name, owner_iss, owner_sub, project, labels FROM imps ORDER BY id
  `.execute(ctx.db);

  expect(result.rows).toStrictEqual([
    { id: 'imp-1', name: 'dev-1', owner_iss: null, owner_sub: null, project: null, labels: '{}' },
    { id: 'imp-2', name: 'dev-2', owner_iss: null, owner_sub: null, project: null, labels: '{}' },
  ]);
});

test('it keeps the indexes of the old table and adds one on project and name', async () => {
  const ctx = await setupTest();
  const before = await ctx.readIndexes();

  await runMigrations(ctx.db);

  const after = await ctx.readIndexes();

  expect(after.filter((name) => !name.startsWith('sqlite_autoindex'))).toStrictEqual(
    [
      ...before.filter((name) => !name.startsWith('sqlite_autoindex')),
      'imps_project_name',
    ].toSorted(),
  );
});

test('it drops the unique name and keeps the unique slot, address and jail uid', async () => {
  const ctx = await setupTest();

  await runMigrations(ctx.db);

  const columns = await sql`
    SELECT ii.name AS column_name FROM pragma_index_list('imps') il, pragma_index_info(il.name) ii
    WHERE il."unique" = 1 AND il.origin <> 'pk' AND il.name <> 'imps_project_name'
    ORDER BY ii.name
  `.execute(ctx.db);

  expect(columns.rows).toStrictEqual([
    { column_name: 'ip' },
    { column_name: 'jail_uid' },
    { column_name: 'slot' },
  ]);
});

test('it keeps every table that points a foreign key at imps', async () => {
  const ctx = await setupTest();
  const before = await ctx.readForeignKeyTables();

  await runMigrations(ctx.db);

  const after = await ctx.readForeignKeyTables();

  expect(after).toStrictEqual(before);
});

test('it adds the imp id and project to the audit log', async () => {
  const ctx = await setupTest();

  await runMigrations(ctx.db);

  const columns = await sql`
    SELECT name FROM pragma_table_info('api_audit') WHERE name IN ('imp_id', 'imp_project')
    ORDER BY name
  `.execute(ctx.db);

  expect(columns.rows).toStrictEqual([{ name: 'imp_id' }, { name: 'imp_project' }]);
});
