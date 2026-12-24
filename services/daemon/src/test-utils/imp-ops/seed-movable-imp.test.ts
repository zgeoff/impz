import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { setupMoveHosts } from './create-move-hosts';
import { seedMovableImp } from './seed-movable-imp';

test('it leaves the imp running, with B on its disk and A in its checkpoint', async () => {
  const ctx = await setupMoveHosts();
  const seeded = await seedMovableImp(ctx.source);
  const imp = await ctx.source.client.imps.get({ name: 'dev' });
  const checkpoint = await ctx.source.storage.openPart(seeded.checkpointId, 'disk');

  const disk = ctx.source.storage.resolveImpPaths(seeded.impId).disk;

  expect({
    state: imp.state,
    disk: readFileSync(disk).toString('utf8', 0, 1),
    checkpoint: readFileSync(checkpoint).toString('utf8', 0, 1),
  }).toStrictEqual({ state: 'running', disk: 'B', checkpoint: 'A' });
});

test('it leaves a stopped imp when asked', async () => {
  const ctx = await setupMoveHosts();

  await seedMovableImp(ctx.source, 'stopped');

  const imp = await ctx.source.client.imps.get({ name: 'dev' });

  expect(imp.state).toBe('stopped');
});
