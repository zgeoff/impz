import { expect, test } from 'bun:test';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import invariant from 'tiny-invariant';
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

  return {
    db: database.db,
    read: async (id: string) => {
      const operation = await readOperation(database.db, id);

      invariant(operation);

      return operation;
    },
    queue: (targetId: string) =>
      database.db.transaction().execute(async (trx) => {
        const outcome = await queueOperation(
          trx,
          shelf,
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
  const queued = await ctx.queue('shelf-1');
  const running = await ctx.queue('shelf-2');
  const undoing = await ctx.queue('shelf-3');
  const ended = await ctx.queue('shelf-4');

  await ctx.run(running);
  await ctx.run(undoing);
  await ctx.undo(undoing);
  await ctx.end(ended);

  const queuedBefore = await ctx.read(queued);
  const runningBefore = await ctx.read(running);
  const undoingBefore = await ctx.read(undoing);
  const endedBefore = await ctx.read(ended);

  await writeInterruptedOperations(ctx.db, {
    message: 'the workshop moved',
    now: 1_800_000_001_000,
  });

  const after = await Promise.all([queued, running, undoing, ended].map((id) => ctx.read(id)));

  const failed = {
    state: 'failed' as const,
    error: { code: 'interrupted', message: 'the workshop moved' },
    endedAt: 1_800_000_001_000,
  };

  expect(after).toStrictEqual([
    { ...queuedBefore, ...failed, revision: queuedBefore.revision + 1 },
    { ...runningBefore, ...failed, revision: runningBefore.revision + 1 },
    { ...undoingBefore, ...failed, revision: undoingBefore.revision + 1 },
    endedBefore,
  ]);
});
