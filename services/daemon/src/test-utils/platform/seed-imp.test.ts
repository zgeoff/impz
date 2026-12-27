import { expect, test } from 'bun:test';
import { createTestDatabase } from './create-test-database';
import { seedImp } from './seed-imp';

function setupTest() {
  return createTestDatabase(() => 450);
}

test('it seeds an imp in the creating state under the supplied name', async () => {
  const ctx = await setupTest();
  const imp = await seedImp(ctx, { name: 'willow' });

  const row = await ctx.db
    .selectFrom('imps')
    .selectAll()
    .where('id', '=', imp.id)
    .executeTakeFirstOrThrow();

  expect(row).toMatchObject({ name: 'willow', state: 'creating', vm_id: null });
});
