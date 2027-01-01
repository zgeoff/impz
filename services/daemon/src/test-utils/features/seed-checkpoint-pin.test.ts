import { expect, test } from 'bun:test';
import { createTestDatabase } from '../platform/create-test-database';
import { buildMockNewCheckpoint } from './build-mock-new-checkpoint';
import { createTestCheckpointPins } from './create-test-checkpoint-pins';
import { seedAdoptedCheckpoint } from './seed-adopted-checkpoint';
import { seedCheckpointPin } from './seed-checkpoint-pin';

test('it pins the checkpoint', async () => {
  const ctx = await createTestDatabase();
  const checkpoint = await seedAdoptedCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: 'ash' }));

  await seedCheckpointPin(ctx.db, checkpoint, 'token:ci');

  const pins = await createTestCheckpointPins(ctx.db);
  const pinned = await pins.listPinnedIDs();

  expect(pinned).toStrictEqual(new Set([checkpoint.id]));
});
