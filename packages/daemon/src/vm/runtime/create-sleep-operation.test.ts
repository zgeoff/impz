import { expect, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readImpByName } from '../../platform/db/list-imps';

async function setupTest(stack: AsyncDisposableStack) {
  const frozenMs = Date.UTC(2026, 2, 4, 5, 6, 7);

  const ctx = await startTestImpd(stack, { frozenClockMs: frozenMs });

  await ctx.createTestImage('ubuntu');

  return { ...ctx, frozenMs };
}

test('it records the sleep time of an imp from the clock impd was given', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.setClock(ctx.frozenMs + 90_000);
  await ctx.client.imps.sleep({ name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  expect(imp.sleptAt?.getTime()).toBe(ctx.frozenMs + 90_000);
});

test('it stamps the memory a sleep commits with the clock impd was given', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.setClock(ctx.frozenMs + 90_000);
  await ctx.client.imps.sleep({ name: 'dev' });

  const artifacts = await ctx.db
    .selectFrom('artifacts')
    .select('meta')
    .where('kind', '=', 'sleep')
    .execute();

  expect(artifacts.map((row) => JSON.parse(String(row.meta)).createdAt)).toStrictEqual([
    ctx.frozenMs + 90_000,
  ]);
});
