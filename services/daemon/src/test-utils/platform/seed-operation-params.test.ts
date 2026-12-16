import { expect, test } from 'bun:test';
import { readOperation } from '@impz/durable';
import { createTestDatabase } from './create-test-database';
import { seedOperation } from './seed-operation';
import { seedOperationParams } from './seed-operation-params';

async function setupTest() {
  const database = await createTestDatabase();

  return {
    db: database.db,
    seed: () =>
      seedOperation(database.db, {
        kind: 'room.tidy',
        params: { room: 'hall', broom: 'b-1' },
        targetId: 'hall',
        state: 'queued',
        nowMs: 1_800_000_000_000,
      }),
  };
}

test('it replaces the params of a stored operation', async () => {
  const ctx = await setupTest();
  const id = await ctx.seed();

  await seedOperationParams(ctx.db, id, { room: 'hall' });

  const operation = await readOperation(ctx.db, id);

  expect(operation?.params).toStrictEqual({ room: 'hall' });
});
