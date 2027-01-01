import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it moves a live hold to a legacy lease', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '012_add_networks');

  await runSql(
    db,
    `INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
     VALUES ('i', 'base', 'r', 'd', 1, 0)`,
  );

  const live = Date.now() + 3_600_000;

  for (const [slot, holdUntil] of [
    [0, live],
    [1, Date.now() - 1000],
    [2, null],
  ] as const) {
    const id = `imp-${String(slot)}`;

    await runSql(
      db,
      `INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip, created_at,
         last_active_at, hold_until)
       VALUES (?, ?, 'i', 'running', 1, 512, ?, ?, 0, 0, ?)`,
      [id, id, slot, `10.66.0.${String(slot * 4 + 2)}`, holdUntil],
    );
  }

  const startedMs = Date.now();

  await runMigrations(db);

  const endedMs = Date.now();

  const leases = await db.selectFrom('imp_leases').selectAll().execute();

  expect(leases).toStrictEqual([
    {
      imp_id: 'imp-0',
      principal: 'legacy',
      label: 'hold',
      display: 'legacy',
      until: live,
      created_at: expect.toBeWithin(startedMs, endedMs + 1),
    },
  ]);
});

test('it clears every hold but a live one', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '012_add_networks');

  await runSql(
    db,
    `INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
     VALUES ('i', 'base', 'r', 'd', 1, 0)`,
  );

  const live = Date.now() + 3_600_000;

  for (const [slot, holdUntil] of [
    [0, live],
    [1, Date.now() - 1000],
    [2, null],
  ] as const) {
    const id = `imp-${String(slot)}`;

    await runSql(
      db,
      `INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip, created_at,
         last_active_at, hold_until)
       VALUES (?, ?, 'i', 'running', 1, 512, ?, ?, 0, 0, ?)`,
      [id, id, slot, `10.66.0.${String(slot * 4 + 2)}`, holdUntil],
    );
  }

  await runMigrations(db);

  const holds = await db.selectFrom('imps').select(['id', 'hold_until']).orderBy('id').execute();

  expect(holds).toStrictEqual([
    { id: 'imp-0', hold_until: live },
    { id: 'imp-1', hold_until: null },
    { id: 'imp-2', hold_until: null },
  ]);
});
