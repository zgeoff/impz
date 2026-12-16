import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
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

test('it boots a running imp in the project through impd when asked for one', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);
  const imp = await seedProjectImp(harness, { name: 'dev-a', project: 'shop', isRunning: true });

  expect(imp).toMatchObject({ name: 'dev-a', project: 'shop', state: 'running' });
});
