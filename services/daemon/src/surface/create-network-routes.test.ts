import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { seedProjectImp } from '../test-utils/platform/seed-project-imp';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack);
}

test('#networks.list names to a caller whose grant covers dev-* only the imps on the network that match, and none of a project imp that shares a name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'dev-a', image: 'base', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'dev-b', image: 'base', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'prod-a', image: 'base', networks: ['lab'] });
  await seedProjectImp(ctx, { name: 'dev-b', project: 'shop' });
  await seedProjectImp(ctx, { name: 'dev-c', project: 'shop', network: 'lab' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const listed = await ctx.buildClient(made.secret).networks.list();

  expect(listed).toStrictEqual([
    { name: 'lab', imps: ['dev-a', 'dev-b'], createdAt: expect.toBeDate() },
  ]);
});
