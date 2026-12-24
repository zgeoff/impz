import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, readdirSync } from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { readImpByName } from '../../platform/db/list-imps';
import { runRestoreSweep } from '../../test-utils/imp-ops/run-restore-sweep';
import { runRestoreTrial } from '../../test-utils/imp-ops/run-restore-trial';
import { seedRestorableImp } from '../../test-utils/imp-ops/seed-restorable-imp';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'checkpoint-restores-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const swap = { isLost: false, tries: 0 };

  const createStorage = () => {
    const storage = createXfsBackend({
      dataDir,
      run: runCommand,
      now: Date.now,
      cloneFile: (source, target) => copyFile(source, target),
    });

    return {
      ...storage,
      commitDiskStage: (impId: string, operationId: string) => {
        swap.tries += 1;

        return swap.isLost
          ? Promise.resolve({ kind: 'unsettled' as const, why: 'the pool does not answer' })
          : storage.commitDiskStage(impId, operationId);
      },
    };
  };

  const impd = await startTestImpd(stack, { dataDir, createStorage });

  return {
    ...impd,
    swap,
    waitForEnd: (id: string) =>
      waitFor(async () => {
        const operation = await impd.client.operations.get({ id });

        expect(operation.endedAt).not.toBeNull();

        return operation;
      }),
    waitForTries: (count: number) =>
      waitFor(() => {
        expect(swap.tries).toBeGreaterThanOrEqual(count);
      }),
  };
}

test('it answers with the operation, which restores the disk and boots the imp', async () => {
  const ctx = await setupTest();
  const seeded = await seedRestorableImp(ctx, 'running');
  const started = await ctx.client.checkpoints.startRestore({ name: 'dev', checkpoint: 'v1' });
  const ended = await ctx.waitForEnd(started.id);
  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    kind: ended.kind,
    end: ended.state,
    state: imp?.state,
    diskBytes: imp?.diskBytes,
    mark: await Bun.file(seeded.disk).slice(0, 1).text(),
  }).toStrictEqual({
    kind: 'imp.restore',
    end: 'succeeded',
    state: 'running',
    diskBytes: 1024 ** 2,
    mark: 'A',
  });
});

test('it refuses a checkpoint that the imp does not have', async () => {
  const ctx = await setupTest();

  await seedRestorableImp(ctx, 'stopped');

  const refused = ctx.client.checkpoints.startRestore({ name: 'dev', checkpoint: 'v2' });

  await expect(refused).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('it refuses other work on an imp whose swap it cannot settle', async () => {
  const ctx = await setupTest();

  await seedRestorableImp(ctx, 'stopped');

  ctx.swap.isLost = true;

  await ctx.client.checkpoints.startRestore({ name: 'dev', checkpoint: 'v1' });
  await ctx.waitForTries(3);

  await expect(ctx.client.imps.start({ name: 'dev' })).rejects.toMatchObject({
    code: 'CONFLICT',
    data: { reason: 'restore_open' },
  });
});

test('it finishes a restore that it could not settle once the storage answers, on the next try', async () => {
  const ctx = await setupTest();

  await seedRestorableImp(ctx, 'running');

  ctx.swap.isLost = true;

  const started = await ctx.client.checkpoints.startRestore({ name: 'dev', checkpoint: 'v1' });

  await ctx.waitForTries(3);

  ctx.swap.isLost = false;

  ctx.advance(61_000);

  const ended = await ctx.waitForEnd(started.id);
  const imp = await readImpByName(ctx.db, 'dev');

  expect({ end: ended.state, state: imp?.state }).toStrictEqual({
    end: 'succeeded',
    state: 'running',
  });
});

test('it removes an imp whose restore is not settled, with its stage', async () => {
  const ctx = await setupTest();
  const seeded = await seedRestorableImp(ctx, 'stopped');

  ctx.swap.isLost = true;

  const started = await ctx.client.checkpoints.startRestore({ name: 'dev', checkpoint: 'v1' });

  await ctx.waitForTries(3);
  await ctx.client.imps.remove({ name: 'dev' });

  const ended = await ctx.waitForEnd(started.id);

  expect({
    end: ended.state,
    imp: await readImpByName(ctx.db, 'dev'),
    hasFolder: existsSync(dirname(seeded.disk)) && readdirSync(dirname(seeded.disk)).length > 0,
  }).toStrictEqual({ end: 'failed', imp: undefined, hasFolder: false });
});

test.each(
  (['xfs', 'zfs'] as const).flatMap((storage) =>
    (['running', 'sleeping'] as const).flatMap((stateBefore) =>
      Array.from({ length: 20 }, (_, index) => ({ storage, stateBefore, index })),
    ),
  ),
)(
  'it leaves a $stateBefore imp on $storage as its row says wherever impd dies, part $index',
  async (row) => {
    const trials = await runRestoreSweep({
      storage: row.storage,
      stateBefore: row.stateBefore,
      event: 'die',
      isBootFailing: false,
      part: { index: row.index, count: 20 },
    });

    expect(trials).not.toBeEmpty();
    expect(trials.filter((trial) => trial.wrong.length > 0)).toBeEmpty();
  },
);

test('it restores the wrong disk when a start clears the stages, so the kill trials can fail', async () => {
  const trial = await runRestoreTrial({
    storage: 'zfs',
    stateBefore: 'running',
    event: 'die',
    isBootFailing: false,
    stopAt: 17,
    breakStorage: (storage) => ({
      ...storage,
      start: (live) => storage.start({ ...live, openOperationIds: new Set() }),
    }),
  });

  expect(trial.wrong).toContain('the disk is marked B');
});
