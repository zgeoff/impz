import { expect, onTestFinished, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { openForwardTunnel, openReverseForward } from '@impz/client';
import type { ReverseRelay } from '@impz/client';
import { buildStubAnswerQueue } from '@impz/shared/test-utils/build-stub-answer-queue';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpByName } from '../platform/db/list-imps';
import { seedLoopbackImp } from '../test-utils/imps/seed-loopback-imp';
import { startStubHeaderEcho } from '../test-utils/network/start-stub-header-echo';
import { seedAwakeUntil } from '../test-utils/platform/seed-awake-until';

async function setupTest(env: Readonly<Record<string, string>> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const cpu: { readTicks: () => number | null } = { readTicks: () => null };

  const harness = await startTestImpd(stack, {
    frozenClockMs: Date.UTC(2026, 0, 1),
    env,
    boundaries: { host: { readCpuTicks: () => Promise.resolve(cpu.readTicks()) } },

    // each server in an imp sends back what it reads
    guest: { dial: () => new PassThrough() },
  });

  await harness.createTestImage('ubuntu');

  const openWebSocket = async (name: string) => {
    const upstream = startStubHeaderEcho(stack);

    const imp = await seedLoopbackImp(
      { db: harness.db, imps: harness.impd.imps },
      { name, httpPort: upstream.port },
    );

    await harness.impd.proxy.syncListeners();

    const port = harness.impd.proxy.readImpPort(imp.id);

    const socket = new WebSocket(`ws://127.0.0.1:${String(port)}/`);

    onTestFinished(() => {
      socket.close();
    });

    await new Promise((resolve) => {
      socket.addEventListener('open', resolve);
    });

    return { imp, socket };
  };

  // assigned, not spread: a spread reads the harness's parts once
  return Object.assign(harness, { cpu, openWebSocket });
}

test('it keeps an idle imp awake before its awake deadline', async () => {
  const ctx = await setupTest({ IMP_IDLE_TIMEOUT_S: '1' });
  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  await seedAwakeUntil(ctx.impd.tableCore, imp.id, ctx.now() + 60_000);

  ctx.advance(30_000);

  await ctx.impd.idle.runCheck();

  const checked = await readImpByName(ctx.db, 'dev');

  expect(checked?.state).toBe('running');
});

test('it sleeps an idle imp after its awake deadline', async () => {
  const ctx = await setupTest({ IMP_IDLE_TIMEOUT_S: '1' });
  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  await seedAwakeUntil(ctx.impd.tableCore, imp.id, ctx.now() + 60_000);

  ctx.advance(60_000 + 1);

  await ctx.impd.idle.runCheck();

  const checked = await readImpByName(ctx.db, 'dev');

  expect(checked?.state).toBe('sleeping');
});

test('it moves the last active time of a busy guest and leaves its last request time unset', async () => {
  const ctx = await setupTest({ IMP_IDLE_TIMEOUT_S: '1' });

  await ctx.impd.imps.createImp({ name: 'dev' });

  const ticks = buildStubAnswerQueue([0, 100]);

  ctx.cpu.readTicks = () => ticks.next();

  await ctx.impd.idle.runCheck();

  ctx.advance(1000);

  await ctx.impd.idle.runCheck();

  const checked = await readImpByName(ctx.db, 'dev');

  expect({
    lastActiveAt: checked?.lastActiveAt,
    lastRequestAt: checked?.lastRequestAt,
  }).toStrictEqual({ lastActiveAt: new Date(ctx.now()), lastRequestAt: null });
});

test('it shows a caller the last request as now while a proxied WebSocket stays open', async () => {
  const ctx = await setupTest();

  await ctx.openWebSocket('web');

  ctx.advance(30 * 60_000);

  await ctx.impd.idle.runCheck();

  const shown = await ctx.client.imps.get({ name: 'web' });

  expect({ state: shown.state, lastRequestAt: shown.lastRequestAt }).toStrictEqual({
    state: 'running',
    lastRequestAt: new Date(ctx.now()),
  });
});

test('it leaves the stored last request alone while a proxied WebSocket stays open', async () => {
  const ctx = await setupTest();

  await ctx.openWebSocket('web');

  const opened = await readImpByName(ctx.db, 'web');

  ctx.advance(30 * 60_000);

  await ctx.impd.idle.runCheck();

  const checked = await readImpByName(ctx.db, 'web');

  expect({ at: checked?.lastRequestAt, active: checked?.lastActiveAt }).toStrictEqual({
    at: opened?.lastRequestAt,
    active: new Date(ctx.now()),
  });
});

test('it keeps an imp awake while a tunnel to it is open, and sleeps it after', async () => {
  const ctx = await setupTest();

  await ctx.impd.imps.createImp({ name: 'dev' });

  const opened = Promise.withResolvers<void>();

  const tunnel = openForwardTunnel({
    baseUrl: ctx.url,
    token: TEST_TOKEN,
    name: 'dev',
    port: 8080,
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onOpened: opened.resolve,
    onData: () => {},
    onEof: () => {},
    onEnd: () => {},
  });

  await opened.promise;

  ctx.advance(30 * 60_000);

  await ctx.impd.idle.runCheck();

  const held = await readImpByName(ctx.db, 'dev');

  tunnel.close();

  const left = await waitFor(async () => {
    ctx.advance(30 * 60_000);

    await ctx.impd.idle.runCheck();

    const imp = await readImpByName(ctx.db, 'dev');

    invariant(imp?.state === 'sleeping');

    return imp;
  });

  expect(held?.state).toBe('running');
  expect(left.state).toBe('sleeping');
});

test('it keeps an imp awake while a relay of a reverse forward is open, and not for its listener', async () => {
  const ctx = await setupTest();

  await ctx.impd.imps.createImp({ name: 'dev' });

  const guest = await ctx.startGuest('dev');

  const relays: ReverseRelay[] = [];

  const forward = openReverseForward({
    baseUrl: ctx.url,
    token: TEST_TOKEN,
    name: 'dev',
    guest: { network: 'tcp', port: 4000 },
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onConnection: (accept) => {
      relays.push(accept({ onData: () => {}, onEof: () => {}, onClose: () => {} }));
    },
  });

  onTestFinished(forward.stop);

  await forward.listening;

  const stream = await guest.connect(4000);

  ctx.advance(30 * 60_000);

  await ctx.impd.idle.runCheck();

  const held = await readImpByName(ctx.db, 'dev');

  stream.destroy();

  const left = await waitFor(async () => {
    ctx.advance(30 * 60_000);

    await ctx.impd.idle.runCheck();

    const imp = await readImpByName(ctx.db, 'dev');

    invariant(imp?.state === 'sleeping');

    return imp;
  });

  expect(relays).toHaveLength(1);
  expect(held?.state).toBe('running');
  expect(left.state).toBe('sleeping');
});

test('it still relays a proxied WebSocket that was open and quiet past the idle time', async () => {
  const ctx = await setupTest();
  const web = await ctx.openWebSocket('web');

  ctx.advance(30 * 60_000);

  await ctx.impd.idle.runCheck();

  const reply = new Promise<string>((resolve) => {
    web.socket.addEventListener('message', (event) => {
      resolve(String(event.data));
    });
  });

  web.socket.send('still here');

  await expect(reply).resolves.toBe('still here');
});

test('it sleeps an idle imp once its proxied WebSocket has closed', async () => {
  const ctx = await setupTest();
  const web = await ctx.openWebSocket('web');

  web.socket.close();

  await waitFor(() => {
    expect(ctx.impd.imps.tracker.count(web.imp.id, 'proxy')).toBe(0);
  });

  ctx.advance(30 * 60_000);

  await ctx.impd.idle.runCheck();

  const checked = await readImpByName(ctx.db, 'web');

  expect(checked?.state).toBe('sleeping');
});

test('it refuses a listener client after a forced sleep and wake replaces its VM', async () => {
  const ctx = await setupTest();
  const imp = await ctx.impd.imps.createImp({ name: 'marsh' });

  const target = { kind: 'name', name: imp.name } as const;

  const listener = await ctx.impd.imps.openListener(
    imp.name,
    { network: 'tcp', port: 3000 },
    null,
    target,
  );

  onTestFinished(listener.close);

  await ctx.impd.imps.sleepImp(target);
  await ctx.impd.imps.wakeImp(target);

  const before = await readImpByName(ctx.db, imp.name);

  ctx.advance(1000);

  const accepted = ctx.impd.imps.openAccept(target, listener.id, 1, 'tunnel');

  await expect(accepted).rejects.toThrow('the listener is gone from this guest');

  const after = await readImpByName(ctx.db, imp.name);

  expect(after?.lastActiveAt).toStrictEqual(before?.lastActiveAt);
  expect(ctx.impd.imps.tracker.count(imp.id)).toBe(0);
});

test('it measures CPU from the sample time even when the second reading arrives late', async () => {
  const ctx = await setupTest({ IMP_IDLE_TIMEOUT_S: '2' });

  await ctx.impd.imps.createImp({ name: 'cedar' });

  const samples = buildStubAnswerQueue([0, 24]);
  const delays = buildStubAnswerQueue([0, 900]);

  ctx.cpu.readTicks = () => {
    const ticks = samples.next();

    ctx.advance(delays.next());

    return ticks;
  };

  await ctx.impd.idle.runCheck();

  ctx.advance(2000);

  const sampledAt = new Date(ctx.now());

  await ctx.impd.idle.runCheck();

  const record = await readImpByName(ctx.db, 'cedar');

  expect(record?.state).toBe('running');
  expect(record?.lastActiveAt).toStrictEqual(sampledAt);
});
