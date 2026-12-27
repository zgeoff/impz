import { expect, test } from 'bun:test';
import { createTestDatabase } from './create-test-database';
import { seedCreatingVM } from './seed-creating-vm';
import { seedImp } from './seed-imp';

test('it names the VM left by a cut create', async () => {
  const ctx = await createTestDatabase(() => 450);
  const imp = await seedImp(ctx);

  await seedCreatingVM(ctx.db, imp.id, 'v_unfinished');

  const row = await ctx.db
    .selectFrom('imps')
    .selectAll()
    .where('id', '=', imp.id)
    .executeTakeFirstOrThrow();

  expect(row).toMatchObject({ state: 'creating', vm_id: 'v_unfinished' });
});

test('it rejects a missing creating row', async () => {
  const ctx = await createTestDatabase(() => 200);

  await expect(seedCreatingVM(ctx.db, 'absent', 'v_elm')).rejects.toThrow();
});
