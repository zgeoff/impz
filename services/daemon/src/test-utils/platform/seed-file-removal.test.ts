import { expect, test } from 'bun:test';
import { openStandaloneSecretTables } from '../../impd/open-standalone-secret-tables';
import { listFileRemovals } from '../../services/secrets-and-grants/storage/list-file-removals';
import { createTestDatabase } from './create-test-database';
import { seedFileRemoval } from './seed-file-removal';

test('it records the value file for removal', async () => {
  const ctx = await createTestDatabase();

  await seedFileRemoval(ctx, 'gh.a1');

  const storage = await openStandaloneSecretTables(ctx.db);
  const recorded = await listFileRemovals(storage);

  expect(recorded).toStrictEqual(['gh.a1']);
});
