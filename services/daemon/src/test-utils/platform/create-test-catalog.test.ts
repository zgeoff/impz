import { expect, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createTestCatalog } from './create-test-catalog';

test('it lists the invented part’s rows for their own imp', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await startTestImpd(stack);

  await ctx.createTestImage('ubuntu');

  const first = await createReadyImp(ctx.client, { name: 'orchard' });
  const other = await createReadyImp(ctx.client, { name: 'meadow' });
  const catalog = await createTestCatalog(ctx.db);

  await catalog.add(first.id, 'harvest');
  await catalog.add(first.id, 'basket');

  const items = await Promise.all([catalog.list(first.id), catalog.list(other.id)]);

  expect(items).toStrictEqual([['basket', 'harvest'], []]);
});
