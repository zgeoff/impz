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

  const insertDependentRows = async (impID: string) => {
    await sql`
      INSERT INTO checkpoints (id, imp_id, label, created_at, disk_bytes)
      VALUES ('cp-1', ${impID}, 'one', 1, 1024)
    `.execute(db);

    await sql`
      INSERT INTO secrets (name, kind, rules, created_at) VALUES ('token', 'bearer', '[]', 1)
    `.execute(db);

    await sql`
      INSERT INTO grants (imp_id, secret_name, secret_generation)
      VALUES (${impID}, 'token', 'g1')
    `.execute(db);

    await sql`INSERT INTO networks (id, name, created_at) VALUES ('net-1', 'lan', 1)`.execute(db);

    await sql`
      INSERT INTO network_members (network_id, imp_id) VALUES ('net-1', ${impID})
    `.execute(db);

    await sql`
      INSERT INTO imp_leases (imp_id, principal, label, display, created_at)
      VALUES (${impID}, 'token:tok-1', 'hold', 'tok', 1)
    `.execute(db);

    await sql`
      INSERT INTO imp_cold_boots (imp_id, boot_id, cause, at)
      VALUES (${impID}, 'boot-1', 'crash', 1)
    `.execute(db);

    await sql`
      INSERT INTO broker_sessions (imp_id, generation, at) VALUES (${impID}, 'g1', 1)
    `.execute(db);

    await sql`INSERT INTO imp_legacy_vms (imp_id, pid) VALUES (${impID}, 42)`.execute(db);
  };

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
    insertDependentRows,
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

  await runMigrationsTo(ctx.db, '057_add_imp_owner_project_labels');

  const after = await ctx.readForeignKeyTables();

  expect(after).toStrictEqual(before);
});

test('it keeps the rows that point a foreign key at an imp, still pointing at it', async () => {
  const ctx = await setupTest();

  await ctx.insertImp(1);
  await ctx.insertDependentRows('imp-1');

  await runMigrationsTo(ctx.db, '057_add_imp_owner_project_labels');

  const result = await sql`
    SELECT 'checkpoints' AS table_name, imp_id FROM checkpoints
    UNION ALL SELECT 'broker_sessions', imp_id FROM broker_sessions
    UNION ALL SELECT 'grants', imp_id FROM grants
    UNION ALL SELECT 'network_members', imp_id FROM network_members
    UNION ALL SELECT 'imp_leases', imp_id FROM imp_leases
    UNION ALL SELECT 'imp_cold_boots', imp_id FROM imp_cold_boots
    UNION ALL SELECT 'imp_legacy_vms', imp_id FROM imp_legacy_vms
    ORDER BY table_name
  `.execute(ctx.db);

  expect(result.rows).toStrictEqual([
    { table_name: 'broker_sessions', imp_id: 'imp-1' },
    { table_name: 'checkpoints', imp_id: 'imp-1' },
    { table_name: 'grants', imp_id: 'imp-1' },
    { table_name: 'imp_cold_boots', imp_id: 'imp-1' },
    { table_name: 'imp_leases', imp_id: 'imp-1' },
    { table_name: 'imp_legacy_vms', imp_id: 'imp-1' },
    { table_name: 'network_members', imp_id: 'imp-1' },
  ]);
});

test('it refuses a labels value that is not a JSON object', async () => {
  const ctx = await setupTest();

  await ctx.insertImp(1);

  await runMigrations(ctx.db);

  await expect(
    sql`UPDATE imps SET labels = '[]' WHERE id = 'imp-1'`.execute(ctx.db),
  ).rejects.toThrow(/CHECK constraint failed/v);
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
