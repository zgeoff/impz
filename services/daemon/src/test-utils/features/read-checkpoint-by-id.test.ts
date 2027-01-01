import { expect, test } from 'bun:test';
import { createTestDatabase } from '../platform/create-test-database';
import { buildMockNewCheckpoint } from './build-mock-new-checkpoint';
import { readCheckpointById } from './read-checkpoint-by-id';
import { seedAdoptedCheckpoint } from './seed-adopted-checkpoint';

test('it reads a seeded checkpoint by its ID', async () => {
  const ctx = await createTestDatabase();

  const seeded = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-one', impId: 'ash' }),
  );

  const read = await readCheckpointById(ctx.db, 'cp-one');

  expect(read).toStrictEqual(seeded);
});
