import { expect, mock, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { call } from '@orpc/server';
import { buildMockCaller } from '../test-utils/identity/build-mock-caller';
import { buildMockImpRecord } from '../test-utils/imps/build-mock-imp-record';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';
import { startStubServiceAgent } from '../test-utils/vm/start-stub-service-agent';
import { createImplementer } from './create-implementer';
import { createServiceRoutes } from './create-service-routes';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  // each read of this clock is 1 s after the one before, so a call that reads it twice decides
  // at two instants
  const clock = { nextMs: Date.UTC(2026, 0, 1) };

  const now = (): number => {
    const read = clock.nextMs;

    clock.nextMs += 1000;

    return read;
  };

  const restartService = mock(() => Promise.resolve());

  const imps = {
    readImpRecord: () => Promise.resolve(buildMockImpRecord({ name: 'dev-a' })),
    listServices: () => Promise.reject(new Error('the test lists no service')),
    addService: () => Promise.reject(new Error('the test adds no service')),
    removeService: () => Promise.reject(new Error('the test removes no service')),
    restartService,
    openServiceLogs: () => Promise.reject(new Error('the test reads no log')),
  };

  const os = createImplementer({
    broker: { readSecretGeneration: () => Promise.resolve(null) },
    imps,
    images: { readImage: () => Promise.resolve(undefined) },
    audit: { record: () => {} },
    now,
    hostId: 'test',
  });

  return Object.assign(harness, {
    stack,
    restartService,
    routes: createServiceRoutes(os, { imps }),
  });
}

test('#services.restart lets a caller whose expiry falls after the call’s check restart a service, though the clock passes the expiry before the handler runs', async () => {
  const ctx = await setupTest();

  const caller = buildMockCaller({
    scope: 'manage',
    imps: ['dev-*'],
    expiresAt: Date.UTC(2026, 0, 1) + 500,
  });

  const restarted = await call(
    ctx.routes.restart,
    { name: 'dev-a', service: 'db' },
    { context: { caller, ends: null }, path: ['services', 'restart'] },
  );

  expect(restarted).toStrictEqual({});
  expect(ctx.restartService).toHaveBeenCalledWith('dev-a', 'db', { canManage: true });
});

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
