import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { readAttachedNics } from './read-attached-nics';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack);
}

test('#readAttachedNics returns the tap of each imp beside the tap of its own lease', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const first = await ctx.imps.createImp({ name: 'first' });
  const second = await ctx.imps.createImp({ name: 'second' });
  const nics = await readAttachedNics(ctx);

  expect(nics).toStrictEqual([
    {
      name: 'first',
      observed: { netns: null, tap: `imp${String(first.slot)}` },
      leased: { netns: null, tap: `imp${String(first.slot)}` },
    },
    {
      name: 'second',
      observed: { netns: null, tap: `imp${String(second.slot)}` },
      leased: { netns: null, tap: `imp${String(second.slot)}` },
    },
  ]);
});

test('#readAttachedNics leaves out an imp with no VM', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.sleepImp({ id: imp.id, by: 'impd' });

  const nics = await readAttachedNics(ctx);

  expect(nics).toStrictEqual([]);
});
