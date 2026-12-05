import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { seedProjectImp } from '../test-utils/platform/seed-project-imp';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('base');

  return { client: harness.client, buildClient: harness.buildClient, db: harness.db };
}

test('#networks.list names to a caller whose grant covers dev-* only the imps on the network that match, and none of a project imp that shares a name', async () => {
  const ctx = await setupTest();

  await ctx.client.networks.create({ name: 'lab' });
  await ctx.client.imps.create({ name: 'dev-a', image: 'base', networks: ['lab'] });
  await ctx.client.imps.create({ name: 'dev-b', image: 'base', networks: ['lab'] });
  await ctx.client.imps.create({ name: 'prod-a', image: 'base', networks: ['lab'] });

  await seedProjectImp(ctx, { name: 'dev-b', project: 'shop' });
  await seedProjectImp(ctx, { name: 'dev-c', project: 'shop', network: 'lab' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const listed = await ctx.buildClient(made.secret).networks.list();

  expect(listed).toStrictEqual([
    { name: 'lab', imps: ['dev-a', 'dev-b'], createdAt: expect.toBeDate() },
  ]);
});
