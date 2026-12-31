import { expect, onTestFinished, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { listCheckpoints } from '../../features/checkpoints/checkpoint-record';
import { buildMockNewCheckpoint } from './build-mock-new-checkpoint';
import { seedLegacyCheckpoint } from './seed-legacy-checkpoint';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const host = await startTestImpd(stack);

  await host.createTestImage('base');

  return host;
}

test('it copies the disk of the imp to the folder of the checkpoint', async () => {
  const ctx = await setupTest();
  const dev = await ctx.imps.createImp({ name: 'dev' });

  writeFileSync(ctx.storage.resolveImpPaths(dev.id).disk, 'disk');

  await seedLegacyCheckpoint(ctx, buildMockNewCheckpoint({ id: 'cp-one', impId: dev.id }));

  const copy = join(ctx.storage.resolveImpPaths(dev.id).checkpointsDir, 'cp-one', 'disk.ext4');

  expect(readFileSync(copy, 'utf8')).toBe('disk');
});

test('it records the checkpoint under the legacy key with the size of the copy', async () => {
  const ctx = await setupTest();
  const dev = await ctx.imps.createImp({ name: 'dev' });

  writeFileSync(ctx.storage.resolveImpPaths(dev.id).disk, 'disk');

  await seedLegacyCheckpoint(ctx, buildMockNewCheckpoint({ id: 'cp-one', impId: dev.id }));

  const listed = await listCheckpoints(ctx.db, dev.id);

  expect(listed).toMatchObject([{ id: 'cp-one', storageKey: `${dev.id}/cp-one`, sizeBytes: 4 }]);
});
