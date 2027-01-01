import { expect, test } from 'bun:test';
import { readImpById } from '../../platform/db/list-imps';
import { createTestDatabase } from './create-test-database';
import { removeImp } from './remove-imp';
import { seedImp } from './seed-imp';
import { seedImpClaim } from './seed-imp-claim';

test('it removes the row of an imp', async () => {
  const ctx = await createTestDatabase();
  const imp = await seedImp(ctx);

  await removeImp(ctx.db, imp.id);

  const after = await readImpById(ctx.db, imp.id);

  expect(after).toBeUndefined();
});

test('it refuses to remove a claimed imp', async () => {
  const ctx = await createTestDatabase();
  const imp = await seedImp(ctx);

  await seedImpClaim(ctx, imp.id);

  await expect(removeImp(ctx.db, imp.id)).rejects.toThrow(`imp ${imp.id} is claimed`);
});
