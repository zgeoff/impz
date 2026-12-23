import { expect, test } from 'bun:test';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { buildRecordingOperation } from '../test-utils/build-recording-operation';
import { buildRecordingStep } from '../test-utils/build-recording-step';
import { createTestDurableDatabase } from '../test-utils/create-test-durable-database';
import { queueOperation } from './queue-operation';
import { readRetryOutcome } from './read-retry-outcome';

async function setupTest() {
  const database = await createTestDurableDatabase();

  const shelf = buildRecordingOperation('shelf.build', [buildRecordingStep({ name: 'cut' })], []);

  return {
    db: database.db,
    queueShelf: () =>
      database.db.transaction().execute((trx) =>
        queueOperation(
          trx,
          shelf,
          {
            params: { label: 'oak' },
            principal: 'owner',
            targetId: 'shelf-1',
            parentId: null,
            retryKey: 'key-1',
            now: 1_800_000_000_000,
          },
          buildTimeSortedIds(),
        ),
      ),
  };
}

test('it returns null for a key that no operation holds', async () => {
  const ctx = await setupTest();

  const outcome = await readRetryOutcome(ctx.db, {
    retryKey: 'key-1',
    kind: 'shelf.build',
    params: { label: 'oak' },
    principal: 'owner',
    now: 1_800_000_000_000,
  });

  expect(outcome).toBeNull();
});

test('it finds the operation of a retry that names no target', async () => {
  const ctx = await setupTest();
  const queued = await ctx.queueShelf();

  const outcome = await readRetryOutcome(ctx.db, {
    retryKey: 'key-1',
    kind: 'shelf.build',
    params: { label: 'oak' },
    principal: 'owner',
    now: 1_800_000_000_000,
  });

  expect(outcome).toStrictEqual({ kind: 'existing', operationId: queued.operationId });
});

test.each([
  { label: 'other params', params: { label: 'ash' }, principal: 'owner', targetId: 'shelf-1' },
  { label: 'another principal', params: { label: 'oak' }, principal: 'guest', targetId: 'shelf-1' },
  { label: 'another target', params: { label: 'oak' }, principal: 'owner', targetId: 'shelf-2' },
])('it reports a conflict for $label', async (row) => {
  const ctx = await setupTest();
  const queued = await ctx.queueShelf();

  const outcome = await readRetryOutcome(ctx.db, {
    retryKey: 'key-1',
    kind: 'shelf.build',
    params: row.params,
    principal: row.principal,
    targetId: row.targetId,
    now: 1_800_000_000_000,
  });

  expect(outcome).toStrictEqual({ kind: 'conflict', operationId: queued.operationId });
});
