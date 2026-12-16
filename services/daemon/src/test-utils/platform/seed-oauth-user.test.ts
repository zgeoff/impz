import { expect, test } from 'bun:test';
import { createTestDatabase } from './create-test-database';
import { seedOAuthUser } from './seed-oauth-user';

test('it adds the row of the user', async () => {
  const ctx = await createTestDatabase();

  await seedOAuthUser(ctx, 'grant-1');

  const rows = await ctx.db.selectFrom('user').select('id').execute();

  expect(rows).toStrictEqual([{ id: 'grant-1' }]);
});
