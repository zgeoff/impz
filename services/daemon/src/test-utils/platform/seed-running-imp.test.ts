import { expect, test } from 'bun:test';
import { createTestDatabase } from './create-test-database';
import { seedRunningImp } from './seed-running-imp';

function setupTest() {
  return createTestDatabase(() => 450);
}

test('it seeds an imp in the running state under the supplied name', async () => {
  const ctx = await setupTest();
  const imp = await seedRunningImp(ctx, { name: 'willow' });

  const row = await ctx.db
    .selectFrom('imps')
    .selectAll()
    .where('id', '=', imp.id)
    .executeTakeFirstOrThrow();

  expect(row).toMatchObject({
    name: 'willow',
    state: 'running',
    vm_id: 'v_active',
    awake_since: 450,
  });
});
