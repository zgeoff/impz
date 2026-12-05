import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';
import { startStubServiceAgent } from '../test-utils/vm/start-stub-service-agent';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  return Object.assign(harness, { stack });
}

test('#services.restart lets a manage token limited to some imps restart a service that runs as root on an imp it reaches', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await ctx.client.imps.create({ name: 'dev-a' });

  const agent = await startStubServiceAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsServices: true,
    stack: ctx.stack,
  });

  await ctx.client.services.add({
    name: 'dev-a',
    service: { name: 'db', argv: ['postgres'], user: 'root' },
  });

  const token = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  await ctx.buildClient(token.secret).services.restart({ name: 'dev-a', service: 'db' });

  expect(agent.requests.map((request) => request.op)).toContain('services.restart');
});

test('#services.restart answers NOT_FOUND to a manage token limited to some imps on an imp it does not reach', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await ctx.client.imps.create({ name: 'prod-a' });

  await startStubServiceAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsServices: true,
    stack: ctx.stack,
  });

  await ctx.client.services.add({
    name: 'prod-a',
    service: { name: 'db', argv: ['postgres'], user: 'root' },
  });

  const token = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const restarting = ctx
    .buildClient(token.secret)
    .services.restart({ name: 'prod-a', service: 'db' });

  expect(restarting).rejects.toMatchObject({ code: 'NOT_FOUND' });
});
