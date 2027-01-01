import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { ignoreRejection } from '@zgeoff/std';
import { buildKillPoints } from './build-kill-points';
import { createTestDatabase } from './create-test-database';
import { runSql } from './run-sql';

async function setupTest() {
  const database = await createTestDatabase();

  return {
    db: database.db,
    readProbe: () => database.db.sqlite.query('select number from probe').all(),
  };
}

test.each([
  { stopAt: 1, rows: [{ number: 1 }] },
  { stopAt: 2, rows: [{ number: 2 }] },
])('it parks a standalone write at point $stopAt', async (row) => {
  const ctx = await setupTest();

  const points = buildKillPoints(row.stopAt);
  const db = points.wrapDatabase(ctx.db);

  await runSql(db, 'create table probe (number integer)');
  await runSql(db, 'insert into probe values (1)');

  points.arm();

  const writing = runSql(db, '/* grow */ UPDATE probe SET number = 2');

  await Promise.race([points.stopped, writing]);

  expect({
    status: Bun.peek.status(writing),
    rows: ctx.readProbe(),
    trace: points.trace,
  }).toStrictEqual({
    status: 'pending',
    rows: [...row.rows],
    trace: (
      [
        { kind: 'write', moment: 'before' },
        { kind: 'write', moment: 'after' },
      ] as const
    ).slice(0, row.stopAt),
  });
});

test('it rejects a parked call once the killed program unwinds', async () => {
  const ctx = await setupTest();

  const points = buildKillPoints(1);
  const db = points.wrapDatabase(ctx.db);

  await runSql(db, 'create table probe (number integer)');

  points.arm();

  const writing = runSql(db, 'insert into probe values (1)');

  await Promise.race([points.stopped, writing]);

  points.unwind();

  await expect(writing).rejects.toThrow();
});

test.each([
  { stopAt: 1, rows: [{ number: 1 }] },
  { stopAt: 2, rows: [{ number: 2 }] },
])('it counts a transaction with a WITH update at commit point $stopAt', async (row) => {
  const ctx = await setupTest();

  const points = buildKillPoints(row.stopAt);
  const db = points.wrapDatabase(ctx.db);

  await runSql(db, 'create table probe (number integer)');
  await runSql(db, 'insert into probe values (1)');

  points.arm();

  const writing = db.transaction().execute((trx) =>
    runSql(
      trx,
      `-- grow
       WITH sizes(number) AS (VALUES (2)),
            chosen AS (SELECT number FROM sizes)
       UPDATE probe SET number = (SELECT number FROM chosen)`,
    ),
  );

  await Promise.race([points.stopped, writing]);

  expect({
    status: Bun.peek.status(writing),
    rows: ctx.readProbe(),
    trace: points.trace,
  }).toStrictEqual({
    status: 'pending',
    rows: [...row.rows],
    trace: (
      [
        { kind: 'commit', moment: 'before' },
        { kind: 'commit', moment: 'after' },
      ] as const
    ).slice(0, row.stopAt),
  });
});

test('it hands the statements of a commit to the check, and none at a driver call', async () => {
  const ctx = await setupTest();

  const seen: (readonly string[])[] = [];

  const points = buildKillPoints((_point, writes) => {
    seen.push(writes.map((query) => query.sql));

    return false;
  });

  const db = points.wrapDatabase(ctx.db);

  await runSql(db, 'create table probe (number integer)');

  points.arm();

  await points.wrapCall('copy', () => Promise.resolve());

  await db.transaction().execute(async (trx) => {
    await runSql(trx, 'select number from probe');
    await runSql(trx, 'insert into probe values (1)');
  });

  expect(seen).toStrictEqual([
    [],
    [],
    ['insert into probe values (1)'],
    ['insert into probe values (1)'],
  ]);
});

test('it skips a WITH read containing write commands in comments and quoted text', async () => {
  const ctx = await setupTest();

  const points = buildKillPoints(1);
  const db = points.wrapDatabase(ctx.db);

  points.arm();

  const reading = db.transaction().execute((trx) =>
    runSql(
      trx,
      `/* UPDATE probe */
       WITH "delete" AS (SELECT 'insert (replace)' AS command)
       SELECT command FROM "delete"`,
    ),
  );

  const rows = await Promise.race([points.stopped, reading]);

  expect({ rows, trace: points.trace }).toStrictEqual({
    rows: [{ command: 'insert (replace)' }],
    trace: [],
  });
});

test.each([
  { stopAt: 1, head: 0 },
  { stopAt: 2, head: 1 },
])('it parks an independent event write at point $stopAt', async (row) => {
  const ctx = await setupTest();

  const points = buildKillPoints(row.stopAt);
  const db = points.wrapDatabase(ctx.db);

  points.arm();

  const writing = db.log.write(
    {
      ev: 'AgentExec',
      impId: 'imp-1',
      name: 'fern',
      actor: 'token',
      actorName: 'ci',
      tty: false,
      command: 'ls',
    },
    1_800_000_000_000,
  );

  await Promise.race([points.stopped, writing]);

  const late = db.log.write(
    {
      ev: 'AgentExec',
      impId: 'imp-1',
      name: 'fern',
      actor: 'token',
      actorName: 'ci',
      tty: false,
      command: 'pwd',
    },
    1_800_000_000_001,
  );

  const head = await ctx.db.log.readHead();

  expect({
    writing: Bun.peek.status(writing),
    late: Bun.peek.status(late),
    head,
    trace: points.trace,
  }).toStrictEqual({
    writing: 'pending',
    late: 'pending',
    head: row.head,
    trace: (
      [
        { kind: 'write', moment: 'before' },
        { kind: 'write', moment: 'after' },
      ] as const
    ).slice(0, row.stopAt),
  });
});

test('it rolls back without running application cleanup after a driver interruption', async () => {
  const ctx = await setupTest();

  const points = buildKillPoints(
    (point) => point.kind === 'driver' && point.method === 'copy' && point.moment === 'after',
  );

  const db = points.wrapDatabase(ctx.db);
  const calls: string[] = [];

  await runSql(db, 'create table probe (number integer)');
  await runSql(db, 'insert into probe values (1)');

  points.arm();

  const writing = db.transaction().execute(async (trx) => {
    await runSql(trx, 'update probe set number = 2');

    try {
      await points.wrapCall('copy', () => Promise.resolve());
    } catch {
      calls.push('catch');
    } finally {
      calls.push('finally');

      await points.wrapCall('cleanup', () => Promise.resolve());
    }
  });

  await Promise.race([points.stopped, writing]);

  expect({
    status: Bun.peek.status(writing),
    rows: ctx.readProbe(),
    calls,
    trace: points.trace,
  }).toStrictEqual({
    status: 'pending',
    rows: [{ number: 1 }],
    calls: [],
    trace: [
      { kind: 'driver', method: 'copy', moment: 'before' },
      { kind: 'driver', method: 'copy', moment: 'after' },
    ],
  });
});

test('it delivers a driver failure when the after point passes', async () => {
  const ctx = await setupTest();

  const points = buildKillPoints(3);
  const db = points.wrapDatabase(ctx.db);

  points.arm();

  const failing = points.wrapCall('copy', () => runSql(db, 'select * from missing_probe'));

  await expect(failing).rejects.toThrowWithMessage(Error, /no such table: missing_probe/u);

  expect(points.trace).toStrictEqual([
    { kind: 'driver', method: 'copy', moment: 'before' },
    { kind: 'driver', method: 'copy', moment: 'after' },
  ]);
});

test('it parks a call of a dead program without running it, and counts it as no point', async () => {
  const points = buildKillPoints(2);

  points.arm();

  const alive = await points.runCall(() => Promise.resolve('ran'));

  ignoreRejection(
    points.wrapCall('copy', () => Promise.resolve()),
    'a parked call fails once it unwinds',
  );

  await points.stopped;

  const ran: string[] = [];

  const parked = points.runCall(() => {
    ran.push('a call after the death');

    return Promise.resolve();
  });

  expect({
    alive,
    status: Bun.peek.status(parked),
    ran,
    points: points.trace.length,
  }).toStrictEqual({ alive: 'ran', status: 'pending', ran: [], points: 2 });
});

test('it waits for an interrupted driver body before reporting the stop', async () => {
  const ctx = await setupTest();

  const points = buildKillPoints(2);
  const released = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const calls: string[] = [];

  points.arm();

  const first = points.wrapCall('copy', async (signal) => {
    await once(signal, 'abort');

    aborted.resolve();

    await released.promise;

    calls.push('finished');
  });

  const second = points.wrapCall('grow', () => runSql(ctx.db, 'select 1'));

  await aborted.promise;

  const beforeRelease = Bun.peek.status(points.stopped);

  released.resolve();

  await points.stopped;

  expect({
    beforeRelease,
    first: Bun.peek.status(first),
    second: Bun.peek.status(second),
    calls,
    trace: points.trace,
  }).toStrictEqual({
    beforeRelease: 'pending',
    first: 'pending',
    second: 'pending',
    calls: ['finished'],
    trace: [
      { kind: 'driver', method: 'copy', moment: 'before' },
      { kind: 'driver', method: 'grow', moment: 'before' },
    ],
  });
});
