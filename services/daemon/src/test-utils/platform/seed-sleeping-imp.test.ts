import { expect, test } from 'bun:test';
import { createTestDatabase } from './create-test-database';
import { seedSleepingImp } from './seed-sleeping-imp';

function setupTest() {
  return createTestDatabase(() => 450);
}

test('it seeds an imp in the sleeping state under the supplied name', async () => {
  const ctx = await setupTest();
  const imp = await seedSleepingImp(ctx, { name: 'willow' });

  const row = await ctx.db
    .selectFrom('imps')
    .selectAll()
    .where('id', '=', imp.id)
    .executeTakeFirstOrThrow();

  expect(row).toMatchObject({ name: 'willow', state: 'sleeping', vm_id: null, slept_at: 450 });
});
