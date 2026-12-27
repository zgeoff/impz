import { expect, onTestFinished, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { openForwardTunnel, openReverseForward } from '@impz/client';
import type { ReverseRelay } from '@impz/client';
import { buildStubAnswerQueue } from '@impz/shared/test-utils/build-stub-answer-queue';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { createForwardedPeers } from '../../network/proxy/forwarded-peers';
import { startWakeProxy } from '../../network/proxy/wake-proxy';
import { createImage } from '../../platform/db/create-image';
import { readImpByName } from '../../platform/db/list-imps';
import { writeLease } from '../../platform/db/list-leases';
import { buildMockLeaseRecord } from '../../test-utils/imps/build-mock-lease-record';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { seedLoopbackImp } from '../../test-utils/imps/seed-loopback-imp';
import { startStubHeaderEcho } from '../../test-utils/network/start-stub-header-echo';
import { buildStubHostResources } from '../../test-utils/vm/build-stub-host-resources';
import { buildImagePaths } from '../../vm/storage/build-imp-paths';
import { createIdleLoop } from './idle-loop';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    frozenClockMs: Date.UTC(2026, 0, 1),

    // each server in an imp sends back what it reads
    guest: { dial: () => new PassThrough() },
  });

  // assigned, not spread: a spread reads the harness's parts once
  return Object.assign(harness, { stack });
}

test('it holds the imp until the end of its earlier lease once the later lease is released', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  const at = ctx.now();
  const lease = { impId: imp.id, principal: 'token:a', display: 'a' };

  await writeLease(
    ctx.db,
    buildMockLeaseRecord({ ...lease, label: 'early', until: new Date(at + 60_000) }),
    { at, reason: 'held' },
  );

  await writeLease(
    ctx.db,
    buildMockLeaseRecord({ ...lease, label: 'late', until: new Date(at + 600_000) }),
    { at, reason: 'held' },
  );

  await ctx.impd.imps.releaseLease(
    { kind: 'name', name: 'dev' },
    { principal: 'token:a', display: 'a' },
    'late',
  );

  const held = await readImpByName(ctx.db, 'dev');

  expect(held?.holdUntil).toStrictEqual(new Date(at + 60_000));
});

test('it reports that it released a lease the caller held', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  const at = ctx.now();

  await writeLease(
    ctx.db,
    buildMockLeaseRecord({
      impId: imp.id,
      principal: 'token:a',
      display: 'a',
      label: 'late',
      until: new Date(at + 600_000),
    }),
    { at, reason: 'held' },
  );

  const released = await ctx.impd.imps.releaseLease(
    { kind: 'name', name: 'dev' },
    { principal: 'token:a', display: 'a' },
    'late',
  );

  expect(released).toBeTrue();
});

test('it keeps an idle imp awake while the earlier of its leases runs', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  const at = ctx.now();
  const lease = { impId: imp.id, principal: 'token:a', display: 'a' };

  await writeLease(
    ctx.db,
    buildMockLeaseRecord({ ...lease, label: 'early', until: new Date(at + 60_000) }),
    { at, reason: 'held' },
  );

  await writeLease(
    ctx.db,
    buildMockLeaseRecord({ ...lease, label: 'late', until: new Date(at + 600_000) }),
    { at, reason: 'held' },
  );

  await ctx.impd.imps.releaseLease(
    { kind: 'name', name: 'dev' },
    { principal: 'token:a', display: 'a' },
    'late',
  );

  ctx.advance(30_000);

  const idle = createIdleLoop({
    config: { ...ctx.config, idleTimeoutS: 1 },
    db: ctx.db,
    imps: ctx.impd.imps,
    now: ctx.now,
    host: buildStubHostResources(),
  });

  await idle.runCheck();

  const checked = await readImpByName(ctx.db, 'dev');

  expect(checked?.state).toBe('running');
});

test('it sleeps an idle imp once the earlier of its leases has ended', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  const at = ctx.now();
  const lease = { impId: imp.id, principal: 'token:a', display: 'a' };

  await writeLease(
    ctx.db,
    buildMockLeaseRecord({ ...lease, label: 'early', until: new Date(at + 60_000) }),
    { at, reason: 'held' },
  );

  await writeLease(
    ctx.db,
    buildMockLeaseRecord({ ...lease, label: 'late', until: new Date(at + 600_000) }),
    { at, reason: 'held' },
  );

  await ctx.impd.imps.releaseLease(
    { kind: 'name', name: 'dev' },
    { principal: 'token:a', display: 'a' },
    'late',
  );

  const idle = createIdleLoop({
    config: { ...ctx.config, idleTimeoutS: 1 },
    db: ctx.db,
    imps: ctx.impd.imps,
    now: ctx.now,
    host: buildStubHostResources(),
  });

  ctx.advance(60_000 + 1);

  await idle.runCheck();

  const checked = await readImpByName(ctx.db, 'dev');

  expect(checked?.state).toBe('sleeping');
});

test('it moves the last active time of a busy guest and leaves its last request time unset', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  await ctx.impd.imps.createImp({ name: 'dev' });

  const ticks = buildStubAnswerQueue([0, 100]);

  const idle = createIdleLoop({
    config: { ...ctx.config, idleTimeoutS: 1, idleCpuPercent: 10 },
    db: ctx.db,
    imps: ctx.impd.imps,
    now: ctx.now,
    host: buildStubHostResources({ readCpuTicks: () => Promise.resolve(ticks.next()) }),
  });

  await idle.runCheck();

  ctx.advance(1000);

  await idle.runCheck();

  const checked = await readImpByName(ctx.db, 'dev');

  expect({
    lastActiveAt: checked?.lastActiveAt,
    lastRequestAt: checked?.lastRequestAt,
  }).toStrictEqual({ lastActiveAt: new Date(ctx.now()), lastRequestAt: null });
});

test('it moves the last request time while a proxied WebSocket stays open with no new request', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = startStubHeaderEcho(ctx.stack);

  const proxy = startWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'web', httpPort: upstream.port },
  );

  await proxy.syncListeners();

  const socket = new WebSocket(`ws://127.0.0.1:${String(proxy.readImpPort(imp.id))}/`);

  onTestFinished(() => {
    socket.close();
  });

  await new Promise((resolve) => {
    socket.addEventListener('open', resolve);
  });

  const idle = createIdleLoop({
    config: { ...ctx.config, idleTimeoutS: 60 },
    db: ctx.db,
    imps: ctx.impd.imps,
    now: ctx.now,
    host: buildStubHostResources(),
  });

  ctx.advance(30 * 60_000);

  await idle.runCheck();

  const checked = await readImpByName(ctx.db, 'web');

  expect({ state: checked?.state, lastRequestAt: checked?.lastRequestAt }).toStrictEqual({
    state: 'running',
    lastRequestAt: new Date(ctx.now()),
  });
});

test('it keeps an imp awake while a tunnel to it is open, and sleeps it after', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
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

  await ctx.createTestImage('ubuntu');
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

  await ctx.createTestImage('ubuntu');

  const upstream = startStubHeaderEcho(ctx.stack);

  const proxy = startWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'web', httpPort: upstream.port },
  );

  await proxy.syncListeners();

  const socket = new WebSocket(`ws://127.0.0.1:${String(proxy.readImpPort(imp.id))}/`);

  onTestFinished(() => {
    socket.close();
  });

  await new Promise((resolve) => {
    socket.addEventListener('open', resolve);
  });

  const idle = createIdleLoop({
    config: { ...ctx.config, idleTimeoutS: 60 },
    db: ctx.db,
    imps: ctx.impd.imps,
    now: ctx.now,
    host: buildStubHostResources(),
  });

  ctx.advance(30 * 60_000);

  await idle.runCheck();

  const reply = new Promise<string>((resolve) => {
    socket.addEventListener('message', (event) => {
      resolve(String(event.data));
    });
  });

  socket.send('still here');

  await expect(reply).resolves.toBe('still here');
});

test('it sleeps an idle imp once its proxied WebSocket has closed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = startStubHeaderEcho(ctx.stack);

  const proxy = startWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'web', httpPort: upstream.port },
  );

  await proxy.syncListeners();

  const socket = new WebSocket(`ws://127.0.0.1:${String(proxy.readImpPort(imp.id))}/`);

  onTestFinished(() => {
    socket.close();
  });

  await new Promise((resolve) => {
    socket.addEventListener('open', resolve);
  });

  const idle = createIdleLoop({
    config: { ...ctx.config, idleTimeoutS: 60 },
    db: ctx.db,
    imps: ctx.impd.imps,
    now: ctx.now,
    host: buildStubHostResources(),
  });

  socket.close();

  await waitFor(() => {
    expect(ctx.impd.imps.tracker.count(imp.id, 'proxy')).toBe(0);
  });

  ctx.advance(30 * 60_000);

  await idle.runCheck();

  const checked = await readImpByName(ctx.db, 'web');

  expect(checked?.state).toBe('sleeping');
});

test('it refuses a listener client after a forced sleep and wake replaces its VM', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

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
