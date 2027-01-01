import { expect, onTestFinished, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import { readInBackground } from '@impz/daemon/test-utils';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { waitFor } from '@zgeoff/testing';
import { IMPD_ORIGIN } from './impd-origin';
import { startDashboardImpd } from './start-dashboard-impd';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dashboardImpd = await startDashboardImpd(stack);

  return { dashboardImpd, client: createImpClient({ url: IMPD_ORIGIN }) };
}

test('it answers a request to the origin of impd from the real impd', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.system.info()).rejects.toMatchObject({
    cause: { response: { status: 401 } },
  });
});

test('it sends the session cookie that impd set back to impd', async () => {
  const ctx = await setupTest();

  await ctx.dashboardImpd.logIn();

  const whoami = await ctx.client.tokens.whoami();

  expect(whoami).toMatchObject({ kind: 'dashboard' });
});

test('it stops sending the session cookie once impd clears it', async () => {
  const ctx = await setupTest();

  await ctx.dashboardImpd.logIn();
  await ctx.client.auth.logout();

  await expect(ctx.client.tokens.whoami()).rejects.toMatchObject({
    cause: { response: { status: 401 } },
  });
});

test('it waits until an event stream has started, so an event published after reaches it', async () => {
  const ctx = await setupTest();

  await ctx.dashboardImpd.harness.createTestImage('base');
  await ctx.dashboardImpd.logIn();

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const seen = await ctx.client.events.snapshot();
  const events = await ctx.client.events.stream(seen.position, { signal: controller.signal });

  const stream = readInBackground(events);

  await ctx.dashboardImpd.waitForEventStream();

  await createReadyImp(ctx.dashboardImpd.harness.client, { name: 'web' });

  await waitFor(() => {
    expect(stream.items).toPartiallyContain({ ev: 'ImpAdded', reason: 'created' });
  });
});

test('it fails the open event streams at a drop', async () => {
  const ctx = await setupTest();

  await ctx.dashboardImpd.logIn();

  const seen = await ctx.client.events.snapshot();
  const events = await ctx.client.events.stream(seen.position);

  await ctx.dashboardImpd.waitForEventStream();

  ctx.dashboardImpd.dropConnections();

  await expect(Array.fromAsync(events)).rejects.toThrow();
});

test('it leaves a waiting request with no answer at a drop', async () => {
  const ctx = await setupTest();

  await ctx.dashboardImpd.harness.createTestImage('base');

  await createReadyImp(ctx.dashboardImpd.harness.client, { name: 'web' });

  await ctx.dashboardImpd.logIn();

  const held = ctx.dashboardImpd.harness.fake.hold('sleep');
  const sleeping = ctx.client.imps.sleep({ name: 'web', waitSeconds: 25 });

  await held.reached;

  ctx.dashboardImpd.dropConnections();

  await expect(sleeping).rejects.toThrow(TypeError);
});

test('it loses the answer of a request that impd did', async () => {
  const ctx = await setupTest();

  await ctx.dashboardImpd.harness.createTestImage('base');
  await ctx.dashboardImpd.logIn();

  ctx.dashboardImpd.loseNextAnswer('/rpc/imps/create');

  await expect(ctx.client.imps.create({ name: 'web' })).rejects.toThrow(TypeError);

  const imps = await ctx.client.imps.list();

  expect(imps.map((imp) => imp.name)).toStrictEqual(['web']);
});

test('it refuses a login with a token impd does not know', async () => {
  const ctx = await setupTest();

  await expect(ctx.dashboardImpd.logIn('imp_nobody.secret')).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
    cause: { response: { status: 401 } },
  });
});
