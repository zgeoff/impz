import { expect, mock, onTestFinished, test } from 'bun:test';
import type { ImpRef } from '@impz/api';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { call } from '@orpc/server';
import type { ImpRecord } from '../platform/db/list-imps';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { buildMockImpRecord } from '../test-utils/imps/build-mock-imp-record';
import { seedProjectImp } from '../test-utils/platform/seed-project-imp';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';
import { startStubServiceAgent } from '../test-utils/vm/start-stub-service-agent';
import { createImplementer } from './create-implementer';
import { createServiceRoutes } from './create-service-routes';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  // each read of this clock moves it on by its step, so a call that reads it twice can decide at
  // two instants
  const clock = { nextMs: 0, stepMs: 0 };

  const now = (): number => {
    const read = clock.nextMs;

    clock.nextMs += clock.stepMs;

    return read;
  };

  const records = new Map<string, ImpRecord>();

  const restartService = mock(() => Promise.resolve());

  const imps = {
    readImpRecord: (name: string) => Promise.resolve(records.get(name)),
    readImpRecordByRef: (ref: ImpRef) => {
      const name = ref.kind === 'name' ? ref.name : '';

      return Promise.resolve(records.get(name));
    },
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
  });

  return Object.assign(harness, {
    stack,
    clock,
    records,
    restartService,
    routes: createServiceRoutes(os, { imps }),
  });
}

test('#services.restart lets a caller whose expiry falls after the call’s check restart a service, though the clock passes the expiry before the handler runs', async () => {
  const ctx = await setupTest();

  ctx.clock.nextMs = Date.UTC(2026, 0, 1);
  ctx.clock.stepMs = 1000;

  const record = buildMockImpRecord({ name: 'dev-a', project: null });

  ctx.records.set('dev-a', record);

  const authenticated = buildMockPrincipal({
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    expiresAt: Date.UTC(2026, 0, 1) + 500,
  });

  const restarted = await call(
    ctx.routes.restart,
    { name: 'dev-a', service: 'db' },
    { context: { principal: authenticated, ends: null }, path: ['services', 'restart'] },
  );

  expect(restarted).toStrictEqual({});

  expect(ctx.restartService).toHaveBeenCalledWith({ kind: 'resolved', imp: record }, 'db', {
    canManage: true,
  });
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

test('#services.list reaches an imp in a project by its project and name', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.10.0';

  const seeded = await seedProjectImp(
    { db: ctx.impd.db, impd: ctx.impd, createTestImage: ctx.createTestImage },
    { name: 'pr-142', project: 'shop', isRunning: true },
  );

  await startStubServiceAgent(buildTestVmPaths(ctx.dataDir, seeded.id).vsockSocket, {
    knowsServices: true,
    stack: ctx.stack,
  });

  const listed = await ctx.client.services.list({ name: 'shop/pr-142' });

  expect(listed).toStrictEqual({ recorded: true, services: [] });
});
