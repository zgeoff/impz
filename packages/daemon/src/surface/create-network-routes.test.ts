import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('base');
  await harness.client.networks.create({ name: 'lab' });
  await harness.client.imps.create({ name: 'dev-a', image: 'base', networks: ['lab'] });
  await harness.client.imps.create({ name: 'prod-a', image: 'base', networks: ['lab'] });

  return { client: harness.client, buildClient: harness.buildClient };
}

test('#networks.list names to a caller whose grant covers dev-* only the imps on the network that match', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const listed = await ctx.buildClient(made.secret).networks.list();

  expect(listed).toStrictEqual([{ name: 'lab', imps: ['dev-a'], createdAt: expect.toBeDate() }]);
});
