import { expect, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createTestCatalog } from './create-test-catalog';

test('it refuses the catalog table when its owner is absent', async () => {
  await using stack = new AsyncDisposableStack();

  const catalog = createTestCatalog();

  await expect(
    startTestImpd(stack, { openDatabase: catalog.options.openDatabase }),
  ).rejects.toThrowWithMessage(
    Error,
    /^the database has tables that this impd does not know: fixture_catalog\./v,
  );
});

test('it lists the invented part’s rows for their own imp', async () => {
  await using stack = new AsyncDisposableStack();

  const catalog = createTestCatalog();

  const ctx = await startTestImpd(stack, catalog.options);

  await ctx.createTestImage('ubuntu');

  const first = await createReadyImp(ctx.client, { name: 'orchard' });
  const other = await createReadyImp(ctx.client, { name: 'meadow' });

  await catalog.add(ctx.impd.tableCore, first.id, 'harvest');
  await catalog.add(ctx.impd.tableCore, first.id, 'basket');

  const items = await Promise.all([catalog.list(first.id), catalog.list(other.id)]);

  expect(items).toStrictEqual([['basket', 'harvest'], []]);
});
