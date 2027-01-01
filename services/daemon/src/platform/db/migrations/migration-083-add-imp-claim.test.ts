import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openImpDatabase } from '../../../core/events/open-imp-database';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { MIGRATIONS, runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-claim-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const openSeeded = async (name: string) => {
    const path = join(directory, name);
    const db = createUnmigratedDatabase(path);

    await runMigrationsTo(db, '082_add_imp_disk_and_fault');

    await runSql(
      db,
      `INSERT INTO imps(id,name,state,kind,vcpus,memory_mib,slot,ip,created_at,last_active_at,
         move_state,move_ticket_id)
       VALUES ('a','ash','stopped','user',1,256,1,'10.66.0.2',1,1,NULL,NULL),
       ('b','birch','stopped','user',1,256,2,'10.66.0.3',2,2,'sending',NULL),
       ('c','cedar','stopped','user',1,256,3,'10.66.0.4',3,3,'moved',NULL),
       ('d','dogwood','creating','user',1,256,4,'10.66.0.5',4,4,'receiving','t1'),
       ('e','elm','running','builder',1,256,5,'10.66.0.6',5,5,NULL,NULL)`,
    );

    const readRows = () => db.selectFrom('imps').selectAll().orderBy('id').execute();

    return {
      db,
      path,
      readRows,
      readState: async () => ({
        rows: await readRows(),
        history: await runSql(db, 'SELECT name FROM kysely_migration ORDER BY name'),
        schema: await runSql(db, 'SELECT type, name, sql FROM sqlite_schema ORDER BY type, name'),
      }),
    };
  };

  return { ...(await openSeeded('before.sqlite')), openSeeded };
}

test('it leaves every imp unclaimed, with its move mark and builder kind as they were', async () => {
  const ctx = await setupTest();
  const before = await ctx.readRows();

  await runMigrationsTo(ctx.db, '083_add_imp_claim');

  const after = await ctx.readRows();

  expect(after).toStrictEqual(
    Array.from(before, (row) => ({
      ...row,
      claim_feature: null,
      claim_key: null,
      claim_owner_may: null,
      claim_hidden: null,
      claim_refusal: null,
    })),
  );
});

test.each([
  {
    point: 'between two columns',
    block: 'ALTER TABLE imps ADD COLUMN claim_hidden INTEGER',
    message: 'duplicate column name: claim_hidden',
  },
  {
    point: 'before its marker',
    block: `CREATE TRIGGER blocked BEFORE INSERT ON kysely_migration
      WHEN NEW.name='083_add_imp_claim' BEGIN SELECT RAISE(ABORT,'blocked marker'); END`,
    message: 'blocked marker',
  },
  {
    point: 'after its marker',
    block: `CREATE TRIGGER blocked AFTER INSERT ON kysely_migration
      WHEN NEW.name='083_add_imp_claim' BEGIN SELECT RAISE(ABORT,'blocked marker'); END`,
    message: 'blocked marker',
  },
])('it rolls back a SQLite error $point', async (row) => {
  const ctx = await setupTest();

  await runSql(ctx.db, row.block);

  const before = await ctx.readState();

  await expect(openImpDatabase(ctx.path, Date.now)).rejects.toThrow(row.message);

  const after = await ctx.readState();

  expect(after).toStrictEqual(before);
});

test.each([
  {
    point: 'between two columns',
    block: 'ALTER TABLE imps ADD COLUMN claim_hidden INTEGER',
    unblock: 'ALTER TABLE imps DROP COLUMN claim_hidden',
  },
  {
    point: 'at its marker',
    block: `CREATE TRIGGER blocked BEFORE INSERT ON kysely_migration
      WHEN NEW.name='083_add_imp_claim' BEGIN SELECT RAISE(ABORT,'blocked marker'); END`,
    unblock: 'DROP TRIGGER blocked',
  },
])('it retries a SQLite error $point and reaches the direct-upgrade state', async (row) => {
  const ctx = await setupTest();
  const direct = await ctx.openSeeded('direct.sqlite');

  await runMigrationsTo(direct.db, '083_add_imp_claim');
  await runSql(ctx.db, row.block);

  await expect(runMigrationsTo(ctx.db, '083_add_imp_claim')).rejects.toThrow();

  await runSql(ctx.db, row.unblock);
  await runMigrationsTo(ctx.db, '083_add_imp_claim');

  const retried = await ctx.readState();
  const expected = await direct.readState();

  expect(retried).toStrictEqual(expected);
});

test('it rejects 083 without writing when the migration registry ends at 082', async () => {
  const ctx = await setupTest();

  await runMigrationsTo(ctx.db, '083_add_imp_claim');

  const before = await ctx.readState();

  const older = Object.fromEntries(
    Object.entries(MIGRATIONS).filter(([name]) => name < '083_add_imp_claim'),
  );

  await expect(runMigrationsTo(ctx.db, '082_add_imp_disk_and_fault', older)).rejects.toThrow(
    "the database is at migration 083_add_imp_claim, newer than this impd's last, 082_add_imp_disk_and_fault",
  );

  const after = await ctx.readState();

  expect(after).toStrictEqual(before);
});

test.each([
  {
    claim_key: 'leaving/t1',
    claim_owner_may: 'run',
    claim_hidden: 1,
    claim_refusal: '{"kind":"refused","code":"BUILDER","message":"it builds an image"}',
  },
  {
    claim_key: '',
    claim_owner_may: 'keep',
    claim_hidden: 0,
    claim_refusal:
      '{ "kind": "refused", "code": "MOVING", "message": "moving", "data": {"retryAfterS": 30} }',
  },
  {
    claim_key: '  ',
    claim_owner_may: 'remove',
    claim_hidden: 1,
    claim_refusal: '{"data":null,"message":"moved","code":"MOVED","kind":"refused"}',
  },
])('it stores a complete claim with ownerMay $claim_owner_may, and its end', async (claim) => {
  const ctx = await setupTest();

  await runMigrationsTo(ctx.db, '083_add_imp_claim');

  const free = await ctx.readRows();

  const imp = ctx.db.updateTable('imps').where('id', '=', 'a');
  const full = { claim_feature: 'moves', ...claim };

  const held = await imp.set(full).returningAll().executeTakeFirstOrThrow();

  await imp
    .set({
      claim_feature: null,
      claim_key: null,
      claim_owner_may: null,
      claim_hidden: null,
      claim_refusal: null,
    })
    .execute();

  const ended = await ctx.readRows();

  expect({ held, ended }).toStrictEqual({
    held: expect.objectContaining({ id: 'a', ...full }),
    ended: free,
  });
});

test.each([
  "claim_feature = 'moves'",
  "claim_key = 'leaving/t1'",
  "claim_owner_may = 'keep'",
  'claim_hidden = 0',
  `claim_refusal = '{"kind":"refused","code":"MOVING","message":"moving"}'`,
])('it refuses to set only %s on a free imp', async (assignment) => {
  const ctx = await setupTest();

  await runMigrationsTo(ctx.db, '083_add_imp_claim');

  await expect(runSql(ctx.db, `UPDATE imps SET ${assignment} WHERE id = 'a'`)).rejects.toThrow(
    'CHECK constraint failed',
  );
});

test.each([
  'claim_feature = NULL',
  'claim_key = NULL',
  'claim_owner_may = NULL',
  'claim_hidden = NULL',
  'claim_refusal = NULL',
  "claim_feature = ''",
  "claim_key = x'6b'",
  "claim_owner_may = 'stop'",
  'claim_hidden = 2',
  'claim_hidden = 0.5',
  "claim_hidden = 'no'",
  "claim_refusal = ''",
  "claim_refusal = 'MOVING'",
  "claim_refusal = 'null'",
  "claim_refusal = '[]'",
  `claim_refusal = '{"kind":"allowed","code":"MOVING","message":"moving"}'`,
  `claim_refusal = '{"kind":"refused","message":"moving"}'`,
  `claim_refusal = '{"kind":"refused","code":7,"message":"moving"}'`,
  `claim_refusal = '{"kind":"refused","code":"MOVING"}'`,
  `claim_refusal = '{"kind":"refused","code":"MOVING","message":null}'`,
  `claim_refusal = '{"kind":"refused","code":"MOVING","message":"moving","token":"t"}'`,
  `claim_refusal = '{"kind":"refused","code":"MOVING","code":"MOVED","message":"moving"}'`,
])('it refuses to change a complete claim with %s', async (assignment) => {
  const ctx = await setupTest();

  await runMigrationsTo(ctx.db, '083_add_imp_claim');

  await runSql(
    ctx.db,
    `UPDATE imps SET claim_feature = 'moves', claim_key = 'leaving/t1', claim_owner_may = 'keep',
       claim_hidden = 0, claim_refusal = '{"kind":"refused","code":"MOVING","message":"moving"}'
     WHERE id = 'a'`,
  );

  await expect(runSql(ctx.db, `UPDATE imps SET ${assignment} WHERE id = 'a'`)).rejects.toThrow(
    'CHECK constraint failed',
  );
});
