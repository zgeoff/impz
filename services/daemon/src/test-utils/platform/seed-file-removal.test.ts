import { expect, test } from 'bun:test';
import { listFileRemovals } from '../../services/secrets-and-grants/storage/list-file-removals';
import { createTestDatabase } from './create-test-database';
import { seedFileRemoval } from './seed-file-removal';

test('it records the value file for removal', async () => {
  const ctx = await createTestDatabase();

  await seedFileRemoval(ctx, 'gh.a1');

  const recorded = await listFileRemovals(ctx.db);

  expect(recorded).toStrictEqual(['gh.a1']);
});
