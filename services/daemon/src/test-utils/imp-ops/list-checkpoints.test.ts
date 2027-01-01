import { expect, test } from 'bun:test';
import { createTestDatabase } from '../platform/create-test-database';
import { buildMockNewCheckpoint } from './build-mock-new-checkpoint';
import { listCheckpoints } from './list-checkpoints';
import { seedAdoptedCheckpoint } from './seed-adopted-checkpoint';

test('it lists the checkpoint seeded for an imp', async () => {
  const ctx = await createTestDatabase();

  const seeded = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ impId: 'ash', label: 'clean' }),
  );

  const listed = await listCheckpoints(ctx.db, 'ash');

  expect(listed).toStrictEqual([seeded]);
});
