import { expect, test } from 'bun:test';
import {
  createChangeSignal,
  createOperationRunner,
  defineOperation,
  queueOperation,
  readOpenOperations,
} from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { sql } from 'kysely';
import type { ImpTransaction } from '../../platform/db/open-database';
import { buildOperationKiller } from './build-operation-killer';
import { createTestDatabase } from './create-test-database';

async function setupTest(
  moment: 'before-commit' | 'after-commit',
  counted: Readonly<
    | { table?: string; pauseAfterCommit?: () => Promise<void> }
    | { step: { kind: string; name: string; state?: 'queued' | 'running' } }
    | { everyTable: true }
  > = {},
  stopAt: number | 'unarmed' = 1,
) {
  const database = await createTestDatabase();

  const tidy = defineOperation<{ readonly room: string }, ImpTransaction>({
    kind: 'room.tidy',
    parseParams: () => ({ room: 'hall' }),
    steps: { sweep: { onRestart: 'rerun', run: () => Promise.resolve(undefined) } },
  });

  const killer = buildOperationKiller({ stopAt, moment, ...counted });
  const wrapped = killer.wrap(database.db);

  const runner = createOperationRunner<ImpTransaction>({
    pause: () => Promise.resolve(),
    ids: buildTimeSortedIds(),
    withTransaction: (run) => wrapped.transaction().execute(run),
    definitions: [tidy],
    changes: createChangeSignal(),
    now: () => 1_800_000_000_000,
    log: { warning: () => {} },
  });

  return {
    killer,
    startTidy: () =>
      runner.start(tidy, {
        params: { room: 'hall' },
        principal: 'owner',
        targetId: null,
        parentId: null,
        retryKey: null,
      }),
    readStepStates: async () => {
      const steps = await database.db.selectFrom('operation_steps').select('state').execute();

      return steps.map((step) => step.state);
    },
    queueTidy: (room = 'hall') =>
      wrapped.transaction().execute((trx) =>
        queueOperation(
          trx,
          tidy,
          {
            params: { room },
            now: 1_800_000_000_000,
            principal: 'owner',
            targetId: null,
            parentId: null,
            retryKey: null,
          },
          buildTimeSortedIds(),
        ),
      ),
    updateAliased: () =>
      wrapped.transaction().execute(async (trx) => {
        await sql`create table widgets (id text not null)`.execute(trx);

        await trx
          .$extendTables<{ widgets: { id: string } }>()
          .updateTable('widgets as set_indexes')
          .set({ id: 'a' })
          .execute();
      }),
    updateSchemaWidgets: () =>
      wrapped.transaction().execute(async (trx) => {
        await sql`create table widgets (digest text not null)`.execute(trx);
        await sql`attach database ':memory:' as set_indexes`.execute(trx);
        await sql`create table set_indexes.widgets (digest text not null)`.execute(trx);

        await trx
          .$extendTables<{ 'set_indexes.widgets': { digest: string } }>()
          .updateTable('set_indexes.widgets')
          .set({ digest: 'a' })
          .execute();
      }),
    updateMainWidgets: () =>
      wrapped.transaction().execute(async (trx) => {
        await sql`create table widgets (digest text not null)`.execute(trx);

        await trx
          .$extendTables<{ 'main.widgets': { digest: string } }>()
          .updateTable('main.widgets')
          .set({ digest: 'a' })
          .execute();
      }),
    readOpen: () => readOpenOperations(database.db),
    wrapAgain: () => killer.wrap(database.db) === database.db,
  };
}

test('it rolls back the write of the transaction it dies at, before its commit', async () => {
  const ctx = await setupTest('before-commit');

  ignoreRejection(
    ctx.queueTidy(),
    'the killer hangs this call at its cut, and the test reads what is left',
  );

  await ctx.killer.stopped;

  await expect(ctx.readOpen()).resolves.toStrictEqual([]);
});

test('it keeps the write of the transaction it dies at, after its commit', async () => {
  const ctx = await setupTest('after-commit');

  ignoreRejection(
    ctx.queueTidy(),
    'the killer hangs this call at its cut, and the test reads what is left',
  );

  await ctx.killer.stopped;

  const open = await ctx.readOpen();

  expect(open.map((operation) => operation.kind)).toStrictEqual(['room.tidy']);
});

test.each([
  { moment: 'before-commit', kept: 2 },
  { moment: 'after-commit', kept: 3 },
] as const)('it stops $moment of the second write after arming', async (row) => {
  const ctx = await setupTest(row.moment, {}, 'unarmed');

  await ctx.queueTidy();

  ctx.killer.arm(2);

  await ctx.queueTidy();

  const caller = ctx.queueTidy();

  ignoreRejection(caller, 'the interrupted caller stays parked');

  await ctx.killer.stopped;

  const open = await ctx.readOpen();

  expect({ kept: open.length, caller: Bun.peek.status(caller) }).toStrictEqual({
    kept: row.kept,
    caller: 'pending',
  });
});

test('it goes on after its commit when the pause in place of its death ends', async () => {
  const pause = Promise.withResolvers<void>();

  const ctx = await setupTest('after-commit', { pauseAfterCommit: () => pause.promise });

  const queued = ctx.queueTidy();

  await ctx.killer.stopped;

  pause.resolve();

  await expect(queued).toResolve();
});

test('it hands an impd that starts after the death the plain database', async () => {
  const ctx = await setupTest('after-commit');

  ignoreRejection(
    ctx.queueTidy(),
    'the killer hangs this call at its cut, and the test reads what is left',
  );

  await ctx.killer.stopped;

  expect(ctx.wrapAgain()).toBeTrue();
});

test('it counts the transactions that write an operation', async () => {
  const ctx = await setupTest('after-commit');

  ignoreRejection(
    ctx.queueTidy(),
    'the killer hangs this call at its cut, and the test reads what is left',
  );

  await ctx.killer.stopped;

  expect(ctx.killer.countWrites()).toBe(1);
});

test('it counts no write of an operation, and lets it commit, when it names another table', async () => {
  const ctx = await setupTest('before-commit', { table: 'set_indexes' });

  await ctx.queueTidy();

  const open = await ctx.readOpen();

  expect({
    open: open.map((operation) => operation.kind),
    writes: ctx.killer.countWrites(),
  }).toStrictEqual({ open: ['room.tidy'], writes: 0 });
});

test('it counts no write to another table when a value of that write is the name of the table', async () => {
  const ctx = await setupTest('before-commit', { table: 'operations_log' });

  await ctx.queueTidy('operations_log');

  const open = await ctx.readOpen();

  expect({
    open: open.map((operation) => operation.kind),
    writes: ctx.killer.countWrites(),
  }).toStrictEqual({ open: ['room.tidy'], writes: 0 });
});

test('it counts a write to the table it names', async () => {
  const ctx = await setupTest('before-commit', { table: 'operations' });

  ignoreRejection(
    ctx.queueTidy(),
    'the killer hangs this call at its cut, and the test reads what is left',
  );

  await ctx.killer.stopped;

  expect(ctx.killer.countWrites()).toBe(1);
});

test('it counts a write to any table when every table counts', async () => {
  const ctx = await setupTest('after-commit', { everyTable: true });

  ignoreRejection(ctx.updateMainWidgets(), 'the transaction stays at the cut');

  await ctx.killer.stopped;

  expect(ctx.killer.countWrites()).toBe(1);
});

test('it counts no write to another table when an alias gives that table the name it names', async () => {
  const ctx = await setupTest('before-commit', { table: 'set_indexes' });

  await ctx.updateAliased();

  expect(ctx.killer.countWrites()).toBe(0);
});

test.each([
  { table: 'set_indexes', writes: 0 },
  { table: 'widgets', writes: 1 },
])(
  'it counts $writes writes for the table $table when a write targets set_indexes.widgets',
  async (row) => {
    const ctx = await setupTest('before-commit', { table: row.table });

    await Promise.race([ctx.updateSchemaWidgets(), ctx.killer.stopped]);

    expect(ctx.killer.countWrites()).toBe(row.writes);
  },
);

test.each([
  { table: 'main', writes: 0 },
  { table: 'widgets', writes: 1 },
])(
  'it counts $writes writes for the table $table when a write targets main.widgets',
  async (row) => {
    const ctx = await setupTest('before-commit', { table: row.table });

    await Promise.race([ctx.updateMainWidgets(), ctx.killer.stopped]);

    expect(ctx.killer.countWrites()).toBe(row.writes);
  },
);

test('it rolls back the transaction that ends the step it names, before its commit', async () => {
  const ctx = await setupTest('before-commit', { step: { kind: 'room.tidy', name: 'sweep' } });

  await ctx.startTidy();

  await ctx.killer.stopped;

  expect({
    writes: ctx.killer.countWrites(),
    states: await ctx.readStepStates(),
  }).toStrictEqual({ writes: 1, states: ['running'] });
});

test('it counts no transaction that ends a step of that name in another kind of operation', async () => {
  const ctx = await setupTest('before-commit', { step: { kind: 'room.dust', name: 'sweep' } });

  await ctx.startTidy();

  await waitFor(async () => {
    const states = await ctx.readStepStates();

    expect(states).toStrictEqual(['succeeded']);
  });

  expect(ctx.killer.countWrites()).toBe(0);
});

test.each(['queued', 'running'] as const)('it stops after a step becomes %s', async (state) => {
  const ctx = await setupTest('after-commit', {
    step: { kind: 'room.tidy', name: 'sweep', state },
  });

  ignoreRejection(ctx.startTidy(), 'the transaction stays at the cut');

  await ctx.killer.stopped;

  const steps = await ctx.readStepStates();

  expect(steps).toStrictEqual([state]);
});
