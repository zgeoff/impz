import { expect, test } from 'bun:test';
import { readImpById } from '../../platform/db/list-imps';
import { createTestDatabase } from './create-test-database';
import { seedProjectImp } from './seed-project-imp';

test('it makes an imp in the project under the name', async () => {
  const ctx = await createTestDatabase();
  const imp = await seedProjectImp(ctx, { name: 'dev-a', project: 'shop' });
  const read = await readImpById(ctx.db, imp.id);

  expect(read).toMatchObject({ name: 'dev-a', project: 'shop' });
});

test('it puts the imp on the network it names', async () => {
  const ctx = await createTestDatabase();

  await ctx.db.insertInto('networks').values({ id: 'net-1', name: 'lab', created_at: 1 }).execute();

  const imp = await seedProjectImp(ctx, { name: 'dev-a', project: 'shop', network: 'lab' });
  const members = await ctx.db.selectFrom('network_members').selectAll().execute();

  expect(members).toStrictEqual([{ imp_id: imp.id, network_id: 'net-1' }]);
});
