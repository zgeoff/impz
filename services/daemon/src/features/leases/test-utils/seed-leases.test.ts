import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { seedLeases } from './seed-leases';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack);
}

test('it holds the imp under the number of leases that is asked', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'bay' });

  await seedLeases(ctx, imp.id, { count: 3, nowMs: ctx.now() });

  const leases = await ctx.client.leases.list({ name: imp.id });

  expect(leases.map((lease) => lease.owner.principal)).toStrictEqual([
    'tailnet:n0',
    'tailnet:n1',
    'tailnet:n2',
  ]);
});
