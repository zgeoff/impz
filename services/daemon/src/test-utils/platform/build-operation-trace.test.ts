import { expect, test } from 'bun:test';
import { defineOperation, queueOperation } from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { ignoreRejection } from '@zgeoff/std';
import { sql } from 'kysely';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildOperationKiller } from './build-operation-killer';
import { buildOperationTrace } from './build-operation-trace';
import { createTestDatabase } from './create-test-database';
import { seedOperation } from './seed-operation';

async function setupTest() {
  const database = await createTestDatabase();

  return {
    db: database.db,
    queue: (kind: string, db: ImpDatabase = database.db) =>
      seedOperation(db, {
        kind,
        params: {},
        targetId: null,
        state: 'queued',
        nowMs: 1_800_000_000_000,
      }),
  };
}

test('it includes a rolled-back transaction and the next commit in order', async () => {
  const ctx = await setupTest();

  await ctx.queue('room.prepare');

  const trace = buildOperationTrace(ctx.db);
  const killer = buildOperationKiller({ stopAt: 1, moment: 'before-commit' });

  ignoreRejection(
    ctx.queue('room.tidy', killer.wrap(ctx.db)),
    'the interrupted caller stays parked',
  );

  await killer.stopped;

  await ctx.queue('room.inspect');

  expect(trace.read()).toStrictEqual({
    writes: ['room.tidy queued', 'room.inspect queued'],
    rolledBack: [1],
  });
});

test('it records the commit that survives a rollback to a savepoint', async () => {
  const ctx = await setupTest();

  const operation = defineOperation<{ readonly room: string }, ImpTransaction>({
    kind: 'room.tidy',
    parseParams: () => ({ room: 'hall' }),
    steps: { sweep: { onRestart: 'rerun', run: () => Promise.resolve(undefined) } },
  });

  const input = {
    params: { room: 'hall' },
    now: 1_800_000_000_000,
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  };

  const trace = buildOperationTrace(ctx.db);

  await ctx.db.transaction().execute(async (trx) => {
    await sql`savepoint feature_rows`.execute(trx);

    await queueOperation(trx, operation, input, buildTimeSortedIds());

    await sql`rollback to feature_rows`.execute(trx);
    await sql`release feature_rows`.execute(trx);

    await queueOperation(trx, operation, input, buildTimeSortedIds());
  });

  expect(trace.read()).toStrictEqual({ writes: ['room.tidy queued'], rolledBack: [] });
});
