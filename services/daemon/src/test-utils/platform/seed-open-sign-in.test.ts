import { expect, test } from 'bun:test';
import { createTestDatabase } from './create-test-database';
import { seedOpenSignIn } from './seed-open-sign-in';

test('it adds a sign-in of a user, with its token', async () => {
  const ctx = await createTestDatabase();

  await seedOpenSignIn(ctx, 'token-of-a-sign-in');

  const rows = await ctx.db
    .selectFrom('session')
    .innerJoin('user', 'user.id', 'session.userId')
    .select(['session.token', 'user.id as userID'])
    .execute();

  expect(rows).toStrictEqual([{ token: 'token-of-a-sign-in', userID: 'user-1' }]);
});
