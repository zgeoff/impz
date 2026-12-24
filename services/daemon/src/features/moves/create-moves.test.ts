import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { pick } from '@zgeoff/std';
import { setupMoveHosts } from '../../test-utils/imp-ops/create-move-hosts';
import { seedMovableImp } from '../../test-utils/imp-ops/seed-movable-imp';

function setupTest() {
  return setupMoveHosts({ isThroughCore: true });
}

test('it brings the imp with every setting to the other host', async () => {
  const ctx = await setupTest();

  await seedMovableImp(ctx.source);

  const before = await ctx.source.client.imps.get({ name: 'dev' });

  await ctx.runMove('dev');

  const after = await ctx.target.client.imps.get({ name: 'dev' });

  expect(after).toMatchObject({
    id: before.id,
    state: 'stopped',
    image: 'base',
    labels: { tier: 'green' },
    vcpus: 3,
    memoryMib: 768,
    maxMemoryMib: 1536,
    cpu: { limit: 1.5, weight: 250 },
    diskMib: 1,
    httpPort: 3456,
    backup: false,
  });
});

test('it brings the checkpoint with its ID, label and time', async () => {
  const ctx = await setupTest();
  const seeded = await seedMovableImp(ctx.source);
  const [before] = await ctx.source.client.checkpoints.list({ name: 'dev' });

  await ctx.runMove('dev');

  const moved = await ctx.target.client.checkpoints.list({ name: 'dev' });

  expect(moved.map((each) => pick(each, ['id', 'label', 'createdAt']))).toStrictEqual([
    { id: seeded.checkpointId, label: 'v1', createdAt: before?.createdAt ?? new Date(0) },
  ]);
});

test('it brings the disk, and the checkpoint restores its own', async () => {
  const ctx = await setupTest();
  const seeded = await seedMovableImp(ctx.source);

  await ctx.runMove('dev');

  const disk = ctx.target.storage.resolveImpPaths(seeded.impId).disk;
  const moved = readFileSync(disk).toString('utf8', 0, 1);

  await ctx.target.client.checkpoints.restore({ name: 'dev', checkpoint: 'v1' });

  const restored = readFileSync(disk).toString('utf8', 0, 1);

  expect({ moved, restored }).toStrictEqual({ moved: 'B', restored: 'A' });
});

test('it leaves no imp on the source', async () => {
  const ctx = await setupTest();

  await seedMovableImp(ctx.source);

  await ctx.runMove('dev');

  const left = await ctx.source.client.imps.list({});

  expect(left).toStrictEqual([]);
});
