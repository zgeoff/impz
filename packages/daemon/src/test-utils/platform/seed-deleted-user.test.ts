import { expect, test } from 'bun:test';
import { createTestDatabase } from './create-test-database';
import { seedDeletedUser } from './seed-deleted-user';

test('it removes the row of the user', async () => {
  const ctx = await createTestDatabase();

  await ctx.db
    .insertInto('user')
    .values({
      id: 'user-1',
      name: 'ann',
      email: 'ann@imp.test',
      emailVerified: 0,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    })
    .execute();

  await seedDeletedUser(ctx, 'user-1');

  const rows = await ctx.db.selectFrom('user').select('id').execute();

  expect(rows).toStrictEqual([]);
});
