import { expect, onTestFinished, test } from 'bun:test';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { defineOperation } from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { createStorageGate } from '../vm/storage/storage-gate';
import { createImpdOperations } from './register-reconcilers';

async function setupTest() {
  const db = await openMigratedCopy(Date.now);

  onTestFinished(() => db.destroy());

  const storageGate = createStorageGate();
  const entered = Promise.withResolvers<void>();

  const write = async () => {
    entered.resolve();

    await storageGate.join(async () => {});
  };

  // a step that waits for the gate inside its own transaction, as a rename of files does
  const move = defineOperation<{ readonly name: string }, ImpTransaction>({
    kind: 'files.move',
    parseParams: () => ({ name: 'files' }),
    steps: {
      commit: {
        onRestart: 'rerun',
        run: () => Promise.resolve({ write }),
      },
    },
  });

  const runner = createImpdOperations({
    db,
    now: () => Date.UTC(2026, 0, 1),
    ids: buildTimeSortedIds(),
    pause: () => Promise.resolve(),
    storageGate,
    definitions: [move],
  });

  return { db, storageGate, entered, move, runner };
}

test('it finishes an operation whose transaction waits for the gate while a sweep holds it', async () => {
  const ctx = await setupTest();

  const queued = await ctx.runner.start(ctx.move, {
    params: { name: 'files' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  const expired = Promise.withResolvers<void>();

  const timer = setTimeout(() => {
    expired.resolve();
  }, 1000);

  onTestFinished(() => {
    clearTimeout(timer);
  });

  const sweepStarted = Promise.withResolvers<void>();

  const sweep = ctx.storageGate.runAlone(async () => {
    sweepStarted.resolve();

    // an unguarded transaction opens within these turns, and the sweep's read then waits for it
    for (let turn = 0; turn < 50; turn += 1) {
      await Promise.race([ctx.entered.promise, yieldTurn()]);
    }

    return ctx.db.selectFrom('imps').select('id').execute();
  }, 10_000);

  await sweepStarted.promise;

  const running = ctx.runner.run(queued.operationId);

  const settled = await Promise.race([
    Promise.all([sweep, running]).then(() => 'finished'),
    expired.promise.then(() => 'stuck'),
  ]);

  expect(settled).toBe('finished');
});
