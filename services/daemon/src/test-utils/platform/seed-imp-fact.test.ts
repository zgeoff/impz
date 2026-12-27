import { expect, test } from 'bun:test';
import { createTestDatabase } from './create-test-database';
import { seedImp } from './seed-imp';
import { seedImpFact } from './seed-imp-fact';

test('it records the survivor and its failure', async () => {
  const ctx = await createTestDatabase(() => 450);
  const imp = await seedImp(ctx);

  await seedImpFact(ctx.db, imp.id, { kind: 'failed', survivor: 'v_held', error: 'did not exit' });

  const row = await ctx.db
    .selectFrom('imps')
    .selectAll()
    .where('id', '=', imp.id)
    .executeTakeFirstOrThrow();

  expect(row).toMatchObject({ state: 'error', vm_id: 'v_held', error: 'did not exit' });
});
