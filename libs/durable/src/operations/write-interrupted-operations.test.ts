import { expect, test } from 'bun:test';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { buildRecordingOperation } from '../test-utils/build-recording-operation';
import { buildRecordingStep } from '../test-utils/build-recording-step';
import { createTestDurableDatabase } from '../test-utils/create-test-durable-database';
import { moveOperation } from './move-operation';
import { moveStep } from './move-step';
import { queueOperation } from './queue-operation';
import { readOperation } from './read-operation';
import { writeInterruptedOperations } from './write-interrupted-operations';
import { writeStepUndo } from './write-step-undo';

async function setupTest() {
  const database = await createTestDurableDatabase();

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'measure' }), buildRecordingStep({ name: 'cut' })],
    [],
  );

  const stool = buildRecordingOperation('stool.build', [buildRecordingStep({ name: 'turn' })], []);

  return {
    db: database.db,
    queue: (kind: 'shelf' | 'stool', targetId: string) =>
      database.db.transaction().execute(async (trx) => {
        const definition = kind === 'shelf' ? shelf : stool;

        const outcome = await queueOperation(
          trx,
          definition,
          {
            params: { label: 'oak' },
            principal: 'owner',
            targetId,
            parentId: null,
            retryKey: null,
            now: 1_800_000_000_000,
          },
          buildTimeSortedIds(),
        );

        if (outcome.kind !== 'queued') {
          throw new Error('the operation was not queued');
        }

        return outcome.operationId;
      }),
    run: (id: string) =>
      database.db.transaction().execute(async (trx) => {
        await moveOperation(trx, {
          id,
          from: 'queued',
          to: 'running',
          set: { current_step: 'measure' },
        });

        await moveStep(trx, { operationId: id, position: 0, from: 'queued', to: 'running' });
      }),
    undo: (id: string) =>
      database.db.transaction().execute(async (trx) => {
        await writeStepUndo(trx, { operationId: id, position: 0, record: { label: 'oak' } });

        await moveOperation(trx, {
          id,
          from: 'running',
          to: 'running',
          set: { ending: 'failed', error_code: 'step_failed', error_message: 'the saw jammed' },
        });
      }),
    end: (id: string) =>
      database.db.transaction().execute(async (trx) => {
        await moveOperation(trx, { id, from: 'queued', to: 'cancelled', set: { ended_at: 1 } });
      }),
  };
}

test('it fails a queued, a running and an undoing operation, and leaves an ended one as it is', async () => {
  const ctx = await setupTest();
  const queued = await ctx.queue('shelf', 'shelf-1');
  const running = await ctx.queue('shelf', 'shelf-2');
  const undoing = await ctx.queue('shelf', 'shelf-3');
  const ended = await ctx.queue('shelf', 'shelf-4');

  await ctx.run(running);
  await ctx.run(undoing);
  await ctx.undo(undoing);
  await ctx.end(ended);

  await writeInterruptedOperations(ctx.db, {
    message: 'the workshop moved',
    now: 1_800_000_001_000,
  });

  const operations = await Promise.all(
    [queued, running, undoing, ended].map((id) => readOperation(ctx.db, id)),
  );

  const interrupted = { code: 'interrupted', message: 'the workshop moved' };

  expect(
    operations.map((operation) => ({ state: operation?.state, error: operation?.error })),
  ).toStrictEqual([
    { state: 'failed', error: interrupted },
    { state: 'failed', error: interrupted },
    { state: 'failed', error: interrupted },
    { state: 'cancelled', error: null },
  ]);
});
