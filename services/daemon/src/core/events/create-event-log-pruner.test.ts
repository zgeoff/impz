import { expect, test } from 'bun:test';
import { createChangeSignal, createOperationRunner, readOperation } from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import type { ImpTransaction } from '../../platform/db/open-database';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createImp } from '../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedOperation } from '../../test-utils/platform/seed-operation';
import { createEventLogPruner } from './create-event-log-pruner';

async function setupTest() {
  const database = await createTestDatabase();

  const clock = { nowMs: Date.now() };
  const pruner = createEventLogPruner(database.db, () => clock.nowMs);

  const operations = createOperationRunner<ImpTransaction>({
    pause: () => Promise.resolve(),
    ids: buildTimeSortedIds(),
    withTransaction: (run) => database.db.transaction().execute(run),
    definitions: [],
    changes: createChangeSignal(),
    now: () => clock.nowMs,
    log: { warning: () => {} },
  });

  return {
    db: database.db,
    clock,
    addEndedOperation: () =>
      seedOperation(database.db, {
        kind: 'room.tidy',
        params: { room: 'hall' },
        targetId: null,
        state: 'ended',
        nowMs: clock.nowMs,
      }),
    readOperation: (id: string) => readOperation(database.db, id),
    reconcile: () =>
      pruner.reconcile({
        signal: new AbortController().signal,
        log: { warning: () => {} },
        startOperation: operations.start,
      }),
  };
}

test('it removes the events older than 7 days', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(ctx.db, buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }));

  ctx.clock.nowMs += 8 * 86_400_000;

  const result = await ctx.reconcile();

  expect(result).toStrictEqual({
    outcome: 'changed',
    summary: 'removed 1 event(s) and 0 operation(s)',
  });

  const read = await ctx.db.log.readAfter(0, 10);

  expect(read).toStrictEqual({ kind: 'reset', prunedThrough: 1 });
});

test('it keeps the events of the last 7 days', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(ctx.db, buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }));

  ctx.clock.nowMs += 86_400_000;

  const result = await ctx.reconcile();

  expect(result).toStrictEqual({
    outcome: 'unchanged',
    summary: 'removed 0 event(s) and 0 operation(s)',
  });
});

test('it removes the operations that ended over 30 days ago', async () => {
  const ctx = await setupTest();
  const operationId = await ctx.addEndedOperation();

  ctx.clock.nowMs += 31 * 86_400_000;

  const result = await ctx.reconcile();

  expect(result).toStrictEqual({
    outcome: 'changed',
    summary: 'removed 0 event(s) and 1 operation(s)',
  });

  const read = await ctx.readOperation(operationId);

  expect(read).toBeNull();
});

test('it keeps an operation that ended a day ago', async () => {
  const ctx = await setupTest();
  const operationId = await ctx.addEndedOperation();

  ctx.clock.nowMs += 86_400_000;

  await ctx.reconcile();

  const read = await ctx.readOperation(operationId);

  expect(read).toMatchObject({ state: 'failed' });
});
