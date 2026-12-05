import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('base');
  await harness.client.imps.create({ name: 'dev-a', image: 'base' });
  await harness.client.imps.create({ name: 'prod-a', image: 'base' });
  await harness.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-201-0' });
  await harness.client.grants.add({ name: 'dev-a', secret: 'gh' });
  await harness.client.grants.add({ name: 'prod-a', secret: 'gh' });

  return { client: harness.client, buildClient: harness.buildClient };
}

test('#secrets.list names to a caller whose grant covers dev-* only the imps that match', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const listed = await ctx.buildClient(made.secret).secrets.list();

  expect(listed.map((secret) => secret.imps)).toStrictEqual([['dev-a']]);
});
