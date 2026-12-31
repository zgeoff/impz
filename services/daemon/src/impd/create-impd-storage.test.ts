import { expect, mock, onTestFinished, test } from 'bun:test';
import { copyFile } from 'node:fs/promises';
import { runCommand } from '@impz/process-bun';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { createXfsBackend } from '../vm/storage/create-xfs-backend';
import type { StorageBackend } from '../vm/storage/storage-backend';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const measureUsage = mock<StorageBackend['measureUsage']>(() =>
    Promise.resolve({ imps: new Map(), isPartial: false }),
  );

  const harness = await startTestImpd(stack, {
    createStorage: (dataDir) => ({
      ...createXfsBackend({
        run: runCommand,
        now: Date.now,
        dataDir,
        cloneFile: (source, target) => copyFile(source, target),
      }),
      measureUsage,
    }),
  });

  return { ...harness, measureUsage };
}

test('it measures the disk usage of an imp with the checkpoints it has', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });
  const checkpoint = await ctx.client.checkpoints.create({ name: 'dev', label: 'clean' });

  ctx.advance(10_000);

  await waitFor(() => {
    expect(ctx.measureUsage).toHaveBeenLastCalledWith([
      { impId: imp.id, checkpointIds: [checkpoint.id], sleepKeys: [] },
    ]);
  });
});
