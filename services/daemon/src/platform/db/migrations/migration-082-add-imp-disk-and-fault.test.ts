import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOutsideWriteTriggers } from '@impz/durable';
import { openImpDatabase } from '../../../core/events/open-imp-database';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-disk-change-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const path = join(directory, 'before.sqlite');
  const db = createUnmigratedDatabase(path);

  await runMigrationsTo(db, '081_retain_handovers');

  await runSql(
    db,
    `
    INSERT INTO imps(id,name,state,vcpus,memory_mib,slot,ip,created_at,last_active_at,oops_hold,oops_boot_id,vm_id)
    VALUES ('a','ash','stopped',1,256,1,'10.66.0.2',1,1,0,NULL,NULL),
    ('b','birch','error',1,256,2,'10.66.0.3',2,2,1,NULL,NULL),
    ('c','cedar','error',1,256,3,'10.66.0.4',3,3,1,'boot-8','v_old')
  `,
  );

  return {
    db,
    path,
    readHistory: () => runSql(db, 'SELECT * FROM kysely_migration ORDER BY name'),
    readRows: () => db.selectFrom('imps').selectAll().orderBy('id').execute(),
  };
}

test('it starts the disk clock once and copies known boot IDs without inventing missing ones', async () => {
  const ctx = await setupTest();
  const before = await ctx.readRows();

  const start = Date.now();

  await runMigrationsTo(ctx.db, '082_add_imp_disk_and_fault');

  const end = Date.now();

  const rows = await ctx.readRows();

  const first = await ctx.db
    .selectFrom('imps')
    .select('disk_changed_at_ms')
    .where('id', '=', 'a')
    .executeTakeFirstOrThrow();

  expect(first.disk_changed_at_ms).toBeWithin(start, end + 1);

  expect(rows).toStrictEqual(
    before.map((row) =>
      Object.assign(row, {
        disk_changed_at_ms: first.disk_changed_at_ms,
        host_fault_boot_id: row.id === 'c' ? 'boot-8' : null,
      }),
    ),
  );

  await runMigrationsTo(ctx.db, '082_add_imp_disk_and_fault');

  const repeated = await ctx.readRows();

  expect(repeated).toStrictEqual(rows);
});

test.each(['BEFORE', 'AFTER'])(
  'it rolls back the columns and all rows when a trigger aborts %s the marker',
  async (timing) => {
    const ctx = await setupTest();
    const before = await ctx.readRows();
    const history = await ctx.readHistory();

    await runSql(
      ctx.db,
      `CREATE TRIGGER blocked ${timing} INSERT ON kysely_migration
    WHEN NEW.name='082_add_imp_disk_and_fault' BEGIN SELECT RAISE(ABORT,'blocked marker'); END`,
    );

    await expect(runMigrationsTo(ctx.db, '082_add_imp_disk_and_fault')).rejects.toThrow(
      'blocked marker',
    );

    const unchanged = await ctx.readRows();

    expect(unchanged).toStrictEqual(before);

    const markers = await ctx.readHistory();

    expect(markers).toStrictEqual(history);

    await runSql(ctx.db, 'DROP TRIGGER blocked');
    await runMigrationsTo(ctx.db, '082_add_imp_disk_and_fault');

    const retried = await ctx.readHistory();

    expect(retried).toStrictEqual([
      ...history,
      { name: '082_add_imp_disk_and_fault', timestamp: expect.any(String) },
    ]);
  },
);

test.each(['oops_hold=2', "oops_boot_id='stray'", "oops_hold=1, oops_boot_id=''"])(
  'it leaves the old database alone with %s',
  async (assignment) => {
    const ctx = await setupTest();

    await runSql(ctx.db, `UPDATE imps SET ${assignment} WHERE id='a'`);

    const before = await ctx.readRows();
    const history = await ctx.readHistory();

    await expect(runMigrations(ctx.db)).rejects.toThrow('invalid kernel fault hold for imp a');

    const unchanged = await ctx.readRows();

    expect(unchanged).toStrictEqual(before);

    const markers = await ctx.readHistory();

    expect(markers).toStrictEqual(history);
  },
);

test('it rolls back a worker upgrade before a retry on the same file', async () => {
  const ctx = await setupTest();
  const before = await ctx.readRows();

  await runSql(
    ctx.db,
    `CREATE TRIGGER blocked BEFORE INSERT ON kysely_migration
    WHEN NEW.name='082_add_imp_disk_and_fault' BEGIN SELECT RAISE(ABORT,'blocked worker'); END`,
  );

  await expect(openImpDatabase(ctx.path, Date.now)).rejects.toThrow('blocked worker');

  const unchanged = await ctx.readRows();

  expect(unchanged).toStrictEqual(before);

  await runSql(ctx.db, 'DROP TRIGGER blocked');

  const reopened = await openImpDatabase(ctx.path, Date.now);

  onTestFinished(() => reopened.destroy());

  const updated = await runSql(reopened, "SELECT host_fault_boot_id FROM imps WHERE id='c'");

  expect(updated).toStrictEqual([{ host_fault_boot_id: 'boot-8' }]);
});

test.each([false, true])(
  'it preserves an outside-write marker only when already present (%s)',
  async (marked) => {
    const ctx = await setupTest();

    await createOutsideWriteTriggers(ctx.db, ['imps']);
    await runSql(ctx.db, 'DROP TRIGGER temp.durable_skip_own_writes');

    if (marked) {
      await runSql(ctx.db, "UPDATE imps SET name='alder' WHERE id='a'");
    }

    const readMarks = () => runSql(ctx.db, 'SELECT * FROM event_log_outside_writes');

    await runMigrations(ctx.db);

    const expected = marked ? [{ id: 1 }] : [];

    const marks = await readMarks();

    expect(marks).toStrictEqual(expected);

    await runSql(ctx.db, "UPDATE imps SET name='beech' WHERE id='b'");

    const later = await readMarks();

    expect(later).toStrictEqual([{ id: 1 }]);
  },
);

test('it keeps detecting outside writes after an aborted backfill', async () => {
  const ctx = await setupTest();

  await createOutsideWriteTriggers(ctx.db, ['imps']);
  await runSql(ctx.db, 'DROP TRIGGER temp.durable_skip_own_writes');

  await runSql(
    ctx.db,
    `CREATE TRIGGER blocked BEFORE UPDATE ON imps WHEN NEW.id='c'
    BEGIN SELECT RAISE(ABORT,'blocked backfill'); END`,
  );

  await expect(runMigrations(ctx.db)).rejects.toThrow('blocked backfill');

  await runSql(ctx.db, "UPDATE imps SET name='elm' WHERE id='a'");

  const marks = await runSql(ctx.db, 'SELECT * FROM event_log_outside_writes');

  expect(marks).toStrictEqual([{ id: 1 }]);
});
