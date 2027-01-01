import { expect, jest, mock, onTestFinished, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { runCommand } from '@impz/process-bun';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { readNextDelayMs } from '@impz/shared/test-utils/read-next-delay-ms';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import { listSlotLeases } from '../../core/life/leases/list-slot-leases';
import { readImpByName, updateImpActivity, updateImpAddress } from '../../core/rows/list-imps';
import { updateImpSettings } from '../../core/rows/update-imp-settings';
import type { ImpdBoundaries } from '../../impd/impd-deps';
import { seedLoopbackImp } from '../../test-utils/core/seed-loopback-imp';
import { waitForFreeSlots } from '../../test-utils/core/wait-for-free-slots';
import { withNamedImp } from '../../test-utils/core/with-named-imp';
import { buildKillPoints } from '../../test-utils/platform/build-kill-points';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { buildTransactionFailure } from '../../test-utils/platform/build-transaction-failure';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { removeImp } from '../../test-utils/platform/remove-imp';
import { runSql } from '../../test-utils/platform/run-sql';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { seedServicePort } from '../../test-utils/platform/seed-service-port';
import { buildMockImpRoute } from '../../test-utils/services/build-mock-imp-route';
import { startStubCutStream } from '../../test-utils/services/start-stub-cut-stream';
import { startStubHeaderEcho } from '../../test-utils/services/start-stub-header-echo';
import { startStubStalledSocketApp } from '../../test-utils/services/start-stub-stalled-socket-app';
import { startTestWakeProxy } from '../../test-utils/services/start-test-wake-proxy';
import { PEER_HEADER, createForwardedPeers, redeemPeerAddress } from './forwarded-peers';

async function setupTest(
  env: Readonly<Record<string, string>> = {},
  boundaries: Pick<ImpdBoundaries, 'proxyPorts' | 'startParts'> = {},
  wrapDatabase: NonNullable<TestImpdOptions['wrapDatabase']> = (db) => db,
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { env, boundaries, wrapDatabase });

  // assigned, not spread: a spread reads the harness's parts once
  return Object.assign(harness, { stack });
}

test('it catches up after a kill between the change of an imp and its follower', async () => {
  const points = buildKillPoints((point) => point.kind === 'commit' && point.moment === 'after');
  const next = { wrap: points.wrapDatabase };

  const ctx = await setupTest({}, {}, (db) => next.wrap(db));

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.impd.imps.createImp({ name: 'orchard' });

  const readLabels = () => ({
    before: ctx.impd.proxy.findKnownLabel('orchard')?.id,
    after: ctx.impd.proxy.findKnownLabel('orchard--shop')?.id,
  });

  points.arm();

  ignoreRejection(
    ctx.client.imps.update({ name: 'orchard', project: 'shop' }),
    'the kill leaves the call with no answer',
  );

  await points.stopped;

  const cut = readLabels();

  next.wrap = (db) => db;

  await ctx.restartImpd();

  const caughtUp = readLabels();

  expect({ cut, caughtUp }).toStrictEqual({
    cut: { before: imp.id, after: undefined },
    caughtUp: { before: undefined, after: imp.id },
  });
});

test('it finds an imp by its whole host label, and not by its bare name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.impd.imps.createImp({ name: 'orchard', project: 'shop' });
  const found = await ctx.impd.proxy.findLabel('orchard--shop');
  const bare = await ctx.impd.proxy.findLabel('orchard');

  expect({ found, bare }).toStrictEqual({
    found: { label: 'orchard--shop', id: imp.id, service: null, isStill: expect.any(Function) },
    bare: null,
  });
});

test('it ends overlapping listener syncs with no listener for an imp the database lost', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const old = await ctx.impd.imps.createImp({ name: 'old' });

  await proxy.syncListeners();

  await removeImp(ctx.db, old.id);

  const fresh = await ctx.impd.imps.createImp({ name: 'new' });

  const first = proxy.syncListeners();

  await removeImp(ctx.db, fresh.id);

  const second = proxy.syncListeners();

  await Promise.all([first, second]);

  expect(proxy.readImpPort(fresh.id)).toBeNull();
});

test('it listens on the proxy port and on the port base plus each imp’s slot by default', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const free = claimFreePorts(2);
  const proxyPort = free.take();
  const portBase = free.take();

  const proxy = startTestWakeProxy({
    config: { ...ctx.config, proxyPort, portBase },
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web' });

  await proxy.syncListeners();

  const response = await fetch(`http://127.0.0.1:${String(proxyPort)}/`, {
    headers: { host: 'localhost' },
  });

  await response.text();

  expect(proxy.port).toBe(proxyPort);
  expect(proxy.readImpPort(imp.id)).toBe(portBase + imp.slot);
  expect(response.status).toBe(404);
});

test('it stops the listener of an imp the database lost', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web' });

  await proxy.syncListeners();

  const port = proxy.readImpPort(imp.id);

  invariant(port !== null);

  await removeImp(ctx.db, imp.id);

  await proxy.syncListeners();

  await expect(fetch(`http://127.0.0.1:${String(port)}/`)).rejects.toThrow();
});

test('it keeps the dashboard session cookie from an imp over HTTP', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const cookies: (string | null)[] = [];

  const handleUpstreamRequest = (request: Request) => {
    cookies.push(request.headers.get('cookie'));

    return new Response('ok');
  };

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: handleUpstreamRequest,
  });

  ctx.stack.defer(() => upstream.stop(true));

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: upstream.port });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');

  await proxy.syncListeners();

  const response = await fetch(`http://127.0.0.1:${String(proxy.readImpPort(imp.id))}/`, {
    headers: { cookie: 'a=1; imp_session=v1.2.secret; __Host-imp_session=v1.2.secret; b=2' },
  });

  await response.text();

  expect(cookies).toStrictEqual(['a=1; b=2']);
});

test('it keeps the dashboard session cookie from an imp over a WebSocket', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const cookies: (string | null)[] = [];

  const handleUpstreamRequest = (request: Request, server: Bun.Server<undefined>) => {
    cookies.push(request.headers.get('cookie'));

    return server.upgrade(request) ? undefined : new Response('no upgrade', { status: 400 });
  };

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: handleUpstreamRequest,
    websocket: { message: () => {} },
  });

  ctx.stack.defer(() => upstream.stop(true));

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: upstream.port });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');

  await proxy.syncListeners();

  const socket = new WebSocket(`ws://127.0.0.1:${String(proxy.readImpPort(imp.id))}/`, {
    headers: { cookie: 'a=1; imp_session=v1.2.secret' },
  });

  onTestFinished(() => {
    socket.close();
  });

  const opened = await new Promise<string>((resolve) => {
    socket.addEventListener('open', () => {
      resolve('open');
    });

    socket.addEventListener('error', () => {
      resolve('error');
    });
  });

  expect(opened).toBe('open');
  expect(cookies).toStrictEqual(['a=1']);
});

test('it relays WebSocket messages both ways', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = startStubHeaderEcho(ctx.stack);

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: upstream.port });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');

  await proxy.syncListeners();

  const socket = new WebSocket(`ws://127.0.0.1:${String(proxy.readImpPort(imp.id))}/`);

  onTestFinished(() => {
    socket.close();
  });

  const reply = new Promise<string>((resolve) => {
    socket.addEventListener('message', (event) => {
      resolve(String(event.data));
    });
  });

  await new Promise((resolve) => {
    socket.addEventListener('open', resolve);
  });

  socket.send('hello');

  const echoed = await reply;

  expect(echoed).toBe('hello');
});

test('it closes a WebSocket client that gets further ahead of its imp than the limit', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const app = await startStubStalledSocketApp(ctx.stack);

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
    maxUpstreamQueueBytes: 65_536,
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'web', httpPort: app.port },
  );

  await proxy.syncListeners();

  const socket = new WebSocket(`ws://127.0.0.1:${String(proxy.readImpPort(imp.id))}/`);

  const closes: { code: number; reason: string }[] = [];

  socket.addEventListener('close', (event) => {
    closes.push({ code: event.code, reason: event.reason });
  });

  await waitFor(() => {
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  const message = new Uint8Array(65_536);

  // 8 MiB, which is more than the limit and what the kernel holds for a connection
  for (let sent = 0; sent < 128; sent += 1) {
    socket.send(message);
  }

  await waitFor(() => {
    expect(closes).toHaveLength(1);
  });

  expect(closes).toStrictEqual([{ code: 1013, reason: 'the service fell behind' }]);
});

test('it relays an early greeting, then text and binary of each frame length, under the subprotocol the imp picks', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const offers: (string | null)[] = [];

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request, server) => {
      offers.push(request.headers.get('sec-websocket-protocol'));

      return server.upgrade(request, { headers: { 'sec-websocket-protocol': 'chat.v2' } })
        ? undefined
        : new Response('no upgrade', { status: 400 });
    },
    websocket: {
      open: (ws) => {
        ws.send('greeting');
      },
      message: (ws, message) => {
        ws.send(message);
      },
    },
  });

  ctx.stack.defer(() => upstream.stop(true));

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'web', httpPort: upstream.port },
  );

  const socket = new WebSocket(`ws://127.0.0.1:${String(proxy.port)}/`, {
    headers: { host: 'web.imp.localhost' },
    protocols: ['chat.v1', 'chat.v2'],
  });

  onTestFinished(() => {
    socket.close();
  });

  socket.binaryType = 'arraybuffer';

  const received: unknown[] = [];

  socket.addEventListener('message', (event) => {
    received.push(event.data);
  });

  await new Promise((resolve) => {
    socket.addEventListener('open', resolve);
  });

  // a WebSocket frame writes its length in 7, 16 or 64 bits, and each of these takes another
  const medium = randomBytes(1000);
  const large = randomBytes(100 * 1024);

  socket.send('hello');
  socket.send(new Uint8Array([0, 1, 254, 255]));
  socket.send(medium);
  socket.send(large);

  await waitFor(() => {
    expect(received).toBeArrayOfSize(5);
  });

  expect(offers.map((offer) => offer?.split(/,\s*/v))).toStrictEqual([['chat.v1', 'chat.v2']]);
  expect(socket.protocol).toBe('chat.v2');

  expect(received).toStrictEqual([
    'greeting',
    'hello',
    new Uint8Array([0, 1, 254, 255]).buffer,
    new Uint8Array(medium).buffer,
    new Uint8Array(large).buffer,
  ]);
});

test('it closes the client’s WebSocket with the code and the reason that the imp gave', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request, server) =>
      server.upgrade(request) ? undefined : new Response('no upgrade', { status: 400 }),
    websocket: {
      message: (ws) => {
        ws.close(4001, 'server-bye');
      },
    },
  });

  ctx.stack.defer(() => upstream.stop(true));

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'web', httpPort: upstream.port },
  );

  const socket = new WebSocket(`ws://127.0.0.1:${String(proxy.port)}/`, {
    headers: { host: 'web.imp.localhost' },
  });

  onTestFinished(() => {
    socket.close();
  });

  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    socket.addEventListener('close', (event) => {
      resolve({ code: event.code, reason: event.reason });
    });
  });

  await new Promise((resolve) => {
    socket.addEventListener('open', resolve);
  });

  socket.send('close');

  await expect(closed).resolves.toStrictEqual({ code: 4001, reason: 'server-bye' });
});

test('it closes the imp’s WebSocket with the code and the reason that the client gave', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const seen = Promise.withResolvers<{ code: number; reason: string }>();

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request, server) =>
      server.upgrade(request) ? undefined : new Response('no upgrade', { status: 400 }),
    websocket: {
      message: () => {},
      close: (_ws, code, reason) => {
        seen.resolve({ code, reason });
      },
    },
  });

  ctx.stack.defer(() => upstream.stop(true));

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'web', httpPort: upstream.port },
  );

  const socket = new WebSocket(`ws://127.0.0.1:${String(proxy.port)}/`, {
    headers: { host: 'web.imp.localhost' },
  });

  onTestFinished(() => {
    socket.close();
  });

  await new Promise((resolve) => {
    socket.addEventListener('open', resolve);
  });

  socket.close(4002, 'client-bye');

  await expect(seen.promise).resolves.toStrictEqual({ code: 4002, reason: 'client-bye' });
});

test.each([['/ui/'], ['/ui/assets/app.js'], ['/health'], ['/rpcx']])(
  'it hands the API no peer handle, and strips a forged one, on %s',
  async (path) => {
    const ctx = await setupTest();

    const seen: (string | null)[] = [];

    const handleApiRequest = (request: Request) => {
      seen.push(request.headers.get(PEER_HEADER));

      return new Response('ok');
    };

    const api = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: handleApiRequest,
    });

    ctx.stack.defer(() => api.stop(true));

    const register = mock(() => 'handle');

    const proxy = startTestWakeProxy({
      config: { ...ctx.config, apiPort: api.port ?? 0 },
      db: ctx.db,
      imps: ctx.impd.imps,
      peers: { register, take: () => null },
      ports: { proxy: 0, slot: () => 0 },
    });

    ctx.stack.defer(() => proxy.stop());

    const apex = proxy.listen({
      port: 0,
      hostname: '127.0.0.1',
      route: () => ({ kind: 'api' }),
    });

    ctx.stack.defer(() => apex.close('now'));

    const response = await fetch(`http://127.0.0.1:${String(apex.port)}${path}`, {
      headers: { [PEER_HEADER]: 'forged' },
    });

    await response.text();

    expect(seen).toStrictEqual([null]);
    expect(register).not.toHaveBeenCalled();
  },
);

test('it hands the API a peer handle for the client’s address on a path that resolves a caller', async () => {
  const ctx = await setupTest();

  const seen: (string | null)[] = [];

  const handleApiRequest = (request: Request) => {
    seen.push(request.headers.get(PEER_HEADER));

    return new Response('ok');
  };

  const api = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: handleApiRequest,
  });

  ctx.stack.defer(() => api.stop(true));

  const register = mock<(address: string) => string>(() => 'handle');

  const proxy = startTestWakeProxy({
    config: { ...ctx.config, apiPort: api.port ?? 0 },
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: { register, take: () => null },
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const apex = proxy.listen({
    port: 0,
    hostname: '127.0.0.1',
    route: () => ({ kind: 'api' }),
  });

  ctx.stack.defer(() => apex.close('now'));

  const response = await fetch(`http://127.0.0.1:${String(apex.port)}/rpc/system/info`, {
    method: 'POST',
    headers: { [PEER_HEADER]: 'forged' },
  });

  await response.text();

  expect(seen).toStrictEqual(['handle']);
  expect(register).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/127\.0\.0\.1$/v));
});

test('it passes the first line of a streamed API answer on while the API holds the next', async () => {
  const ctx = await setupTest();

  const second = Promise.withResolvers<void>();

  onTestFinished(() => {
    second.resolve();
  });

  const handleApiRequest = () => {
    const body = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        controller.enqueue(new TextEncoder().encode('first\n'));

        await second.promise;

        controller.enqueue(new TextEncoder().encode('second\n'));
        controller.close();
      },
    });

    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  };

  const api = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: handleApiRequest,
  });

  ctx.stack.defer(() => api.stop(true));

  const proxy = startTestWakeProxy({
    config: { ...ctx.config, apiPort: api.port ?? 0 },
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const apex = proxy.listen({
    port: 0,
    hostname: '127.0.0.1',
    route: () => ({ kind: 'api' }),
  });

  ctx.stack.defer(() => apex.close('now'));

  const response = await fetch(`http://127.0.0.1:${String(apex.port)}/rpc/images/buildStream`, {
    method: 'POST',
    body: 'tar',
  });

  invariant(response.body);

  const lines = response.body.pipeThrough(new TextDecoderStream()).getReader();

  const first = await lines.read();

  expect(first.value).toBe('first\n');
});

test('it passes on an API answer that comes after 400 s of fake time', async () => {
  const ctx = await setupTest();

  const held = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();

  onTestFinished(() => {
    release.resolve(undefined);
  });

  const handleApiRequest = async () => {
    held.resolve(undefined);

    await release.promise;

    return new Response('the long answer');
  };

  const api = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    fetch: handleApiRequest,
  });

  ctx.stack.defer(() => api.stop(true));

  const proxy = startTestWakeProxy({
    config: { ...ctx.config, apiPort: api.port ?? 0 },
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const apex = proxy.listen({
    port: 0,
    hostname: '127.0.0.1',
    route: () => ({ kind: 'api' }),
  });

  ctx.stack.defer(() => apex.close('now'));
  jest.useFakeTimers();

  onTestFinished(() => {
    jest.useRealTimers();
  });

  // the client's own hop lifts Bun's limit, so only the proxy is under test
  const call = fetch(`http://127.0.0.1:${String(apex.port)}/rpc/backups/run`, {
    method: 'POST',
    body: '{}',
    timeout: false,
  });

  await held.promise;

  jest.advanceTimersByTime(400_000);
  jest.useRealTimers();
  release.resolve(undefined);

  const response = await call;
  const text = await response.text();

  expect(response.status).toBe(200);
  expect(text).toBe('the long answer');
});

test('it passes the rest of a streamed API answer on once the API sends it', async () => {
  const ctx = await setupTest();

  const second = Promise.withResolvers<void>();

  const handleApiRequest = () => {
    const body = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        controller.enqueue(new TextEncoder().encode('first\n'));

        await second.promise;

        controller.enqueue(new TextEncoder().encode('second\n'));
        controller.close();
      },
    });

    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  };

  const api = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: handleApiRequest,
  });

  ctx.stack.defer(() => api.stop(true));

  const proxy = startTestWakeProxy({
    config: { ...ctx.config, apiPort: api.port ?? 0 },
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const apex = proxy.listen({
    port: 0,
    hostname: '127.0.0.1',
    route: () => ({ kind: 'api' }),
  });

  ctx.stack.defer(() => apex.close('now'));

  const response = await fetch(`http://127.0.0.1:${String(apex.port)}/rpc/images/buildStream`, {
    method: 'POST',
    body: 'tar',
  });

  second.resolve();

  const body = await response.text();

  expect(body).toBe('first\nsecond\n');
});

test.each([['box.tail1234.ts.net'], ['imp.example.com'], ['imp.tail1234.ts.net']])(
  'it sends a request on an imp’s port to the imp, not the API, for Host %s',
  async (host) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const toApi = mock();

    const upstream = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      routes: {
        '/*': (request: Request) => new Response(`imp got ${request.headers.get('host') ?? ''}`),
      },
    });

    ctx.stack.defer(() => upstream.stop(true));

    const handleApiRequest = () => {
      toApi();

      return new Response('api');
    };

    const api = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: handleApiRequest,
    });

    ctx.stack.defer(() => api.stop(true));

    const proxy = startTestWakeProxy({
      config: { ...ctx.config, apiPort: api.port ?? 0 },
      db: ctx.db,
      imps: ctx.impd.imps,
      peers: createForwardedPeers(Date.now),
      ports: { proxy: 0, slot: () => 0 },
    });

    ctx.stack.defer(() => proxy.stop());

    const imp = await ctx.impd.imps.createImp({ name: 'box', httpPort: upstream.port });

    await updateImpAddress(ctx.db, imp.id, '127.0.0.1');

    await proxy.syncListeners();

    const response = await fetch(
      `http://127.0.0.1:${String(proxy.readImpPort(imp.id))}/rpc/system/info`,
      { method: 'POST', headers: { host } },
    );

    const body = await response.text();

    expect(body).toBe(`imp got ${host}`);
    expect(toApi).not.toHaveBeenCalled();
  },
);

test('it passes tailscale serve’s headers on to the imp, with the session and peer handle stripped', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const received: Headers[] = [];

  const handleUpstreamRequest = (request: Request) => {
    received.push(request.headers);

    return new Response('imp');
  };

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: handleUpstreamRequest,
  });

  ctx.stack.defer(() => upstream.stop(true));

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'box', httpPort: upstream.port });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');

  await proxy.syncListeners();

  const response = await fetch(`http://127.0.0.1:${String(proxy.readImpPort(imp.id))}/`, {
    headers: {
      host: 'box.tail1234.ts.net',
      'x-forwarded-for': '100.101.1.2',
      'x-forwarded-proto': 'https',
      'tailscale-user-login': 'alice@example.com',
      cookie: 'a=1; imp_session=v1.2.secret',
      [PEER_HEADER]: 'forged',
    },
  });

  await response.text();

  const [headers] = received;

  invariant(headers);

  expect(headers.get('x-forwarded-host')).toBe('box.tail1234.ts.net');

  expect(headers.get('x-forwarded-for')).toMatch(
    /^100\.101\.1\.2, (?<v4mapped>::ffff:)?127\.0\.0\.1$/v,
  );

  expect(headers.get('tailscale-user-login')).toBe('alice@example.com');
  expect(headers.get('cookie')).toBe('a=1');
  expect(headers.get(PEER_HEADER)).toBeNull();
});

test('it routes the Host-named imp on the proxy port', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    routes: { '/*': () => new Response('imp') },
  });

  ctx.stack.defer(() => upstream.stop(true));

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: upstream.port });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');

  const response = await fetch(`http://127.0.0.1:${String(proxy.port)}/`, {
    headers: { host: 'web.imp.localhost' },
  });

  const body = await response.text();

  expect(body).toBe('imp');
});

test('it sends the next request to the port that an update of the imp set', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const before = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response('from the first port'),
  });

  ctx.stack.defer(() => before.stop(true));

  const after = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response('from the second port'),
  });

  ctx.stack.defer(() => after.stop(true));

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'web', httpPort: before.port },
  );

  const url = `http://127.0.0.1:${String(proxy.port)}/`;

  const first = await fetch(url, { headers: { host: 'web.imp.localhost' } });

  await first.text();
  await ctx.client.imps.update({ name: 'web', httpPort: after.port });

  const second = await fetch(url, { headers: { host: 'web.imp.localhost' } });

  await expect(second.text()).resolves.toBe('from the second port');
});

test('it returns the time of the last proxied request as the imp’s lastRequestAt', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    routes: { '/*': () => new Response('imp') },
  });

  ctx.stack.defer(() => upstream.stop(true));

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'web', httpPort: upstream.port },
  );

  const before = ctx.now();

  const response = await fetch(`http://127.0.0.1:${String(proxy.port)}/`, {
    headers: { host: 'web.imp.localhost' },
  });

  await response.text();

  const after = ctx.now();

  const shown = await ctx.client.imps.get({ name: 'web' });

  expect(shown.lastRequestAt?.getTime()).toBeWithin(before, after + 1);
});

test('it moves the imp’s lastActiveAt and lastRequestAt both to the time of a proxied request', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    routes: { '/*': () => new Response('imp') },
  });

  ctx.stack.defer(() => upstream.stop(true));

  const proxy = startTestWakeProxy({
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

  await updateImpActivity(ctx.db, imp.id, new Date('2026-01-01T00:00:00Z'));

  const before = ctx.now();

  const response = await fetch(`http://127.0.0.1:${String(proxy.port)}/`, {
    headers: { host: 'web.imp.localhost' },
  });

  await response.text();

  const after = ctx.now();

  const requested = await readImpByName(ctx.db, 'web');

  expect({
    lastActiveAt: requested?.lastActiveAt.getTime(),
    lastRequestAt: requested?.lastRequestAt?.getTime(),
  }).toStrictEqual({
    lastActiveAt: expect.toBeWithin(before, after + 1),
    lastRequestAt: expect.toBeWithin(before, after + 1),
  });
});

test('it leaves lastRequestAt off an imp that no proxied request reached', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'web' });

  const shown = await ctx.client.imps.get({ name: 'web' });

  expect(shown).not.toContainKey('lastRequestAt');
});

test('it answers a Host that names no imp on the proxy port with a 404 that says how', async () => {
  const ctx = await setupTest();

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const response = await fetch(`http://127.0.0.1:${String(proxy.port)}/`, {
    headers: { host: 'localhost' },
  });

  expect(response.status).toBe(404);

  const body = await response.text();

  expect(body).toInclude(`Use http://&lt;imp&gt;.imp.localhost:${String(ctx.config.proxyPort)}/.`);
});

test('it answers an imp that does not exist with a 404 that names it', async () => {
  const ctx = await setupTest();

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const response = await fetch(`http://127.0.0.1:${String(proxy.port)}/`, {
    headers: { host: 'nope.imp.localhost' },
  });

  expect(response.status).toBe(404);

  const body = await response.text();

  expect(body).toInclude('There is no imp named nope.');
});

test('it answers an imp that cannot wake with a 503 that names the reason', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web' });

  await withNamedImp(ctx.db, 'web', ctx.impd.imps.stopImp);

  await proxy.syncListeners();

  ctx.fake.queue('boot', 'fail');

  const response = await fetch(`http://127.0.0.1:${String(proxy.readImpPort(imp.id))}/`);
  const body = await response.text();

  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBeNull();
  expect(body).toInclude('web could not wake: boot failed: no agent');
});

test('it answers a public request for an imp that cannot wake with a 503 that names nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web' });

  await withNamedImp(ctx.db, 'web', ctx.impd.imps.stopImp);

  const listener = proxy.listen({
    port: 0,
    hostname: '127.0.0.1',
    route: () => buildMockImpRoute({ id: imp.id, label: 'web', visitor: 'public' }),
  });

  ctx.stack.defer(() => listener.close('now'));
  ctx.fake.queue('boot', 'fail');

  const response = await fetch(`http://127.0.0.1:${String(listener.port)}/`);
  const body = await response.text();

  expect(response.status).toBe(503);
  expect(body).toInclude('This site is not available right now.');
  expect(body).not.toInclude('web');
});

test('it answers an unauthorized route with a 401 and its challenge', async () => {
  const ctx = await setupTest();

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const listener = proxy.listen({
    port: 0,
    hostname: '127.0.0.1',
    route: () => ({ kind: 'unauthorized', challenge: 'Bearer realm="web", charset="UTF-8"' }),
  });

  ctx.stack.defer(() => listener.close('now'));

  const response = await fetch(`http://127.0.0.1:${String(listener.port)}/`);

  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe('Bearer realm="web", charset="UTF-8"');
});

test('it answers a limited route with a 429 and its Retry-After', async () => {
  const ctx = await setupTest();

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const listener = proxy.listen({
    port: 0,
    hostname: '127.0.0.1',
    route: () => ({ kind: 'limited', detail: 'Too many open requests.', retryAfterS: 7 }),
  });

  ctx.stack.defer(() => listener.close('now'));

  const response = await fetch(`http://127.0.0.1:${String(listener.port)}/`);

  expect(response.status).toBe(429);
  expect(response.headers.get('retry-after')).toBe('7');
});

test('it wakes a sleeping imp and says how long the wake took', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    routes: { '/*': () => new Response('imp') },
  });

  ctx.stack.defer(() => upstream.stop(true));

  const logs = captureImpdLogs();

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: {
      // a wake sets the row's address back to the slot's, and the upstream listens on loopback
      openGuest: async (name, options) => {
        const running = await ctx.impd.imps.openGuest(name, options);

        return { ...running, imp: { ...running.imp, ip: '127.0.0.1' } };
      },
    },
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: upstream.port });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');
  await withNamedImp(ctx.db, 'web', ctx.impd.imps.sleepImp);

  await proxy.syncListeners();

  const response = await fetch(`http://127.0.0.1:${String(proxy.readImpPort(imp.id))}/a`);

  await response.text();

  expect(response.headers.get('x-imp-wake-ms')).toMatch(/^\d+$/v);

  expect(logs).toContain(
    `INFO impd.proxy imp=web woke in ${String(response.headers.get('x-imp-wake-ms'))}ms for GET /a`,
  );
});

test('it wakes a sleeping imp for a WebSocket upgrade and relays its messages', async () => {
  const ports = claimFreePorts(1);
  const httpPort = ports.take();

  // a loopback subnet gives the imp an address that a server here can listen on, wake after wake
  const ctx = await setupTest({ IMP_SUBNET: '127.0.0.0/16' });

  await ctx.createTestImage('ubuntu');

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort });

  const upstream = Bun.serve({
    port: httpPort,
    hostname: imp.ip,
    fetch: (request, server) =>
      server.upgrade(request) ? undefined : new Response('no upgrade', { status: 400 }),
    websocket: {
      message: (ws, message) => {
        ws.send(message);
      },
    },
  });

  ctx.stack.defer(() => upstream.stop(true));

  await withNamedImp(ctx.db, 'web', ctx.impd.imps.sleepImp);

  const socket = new WebSocket(`ws://127.0.0.1:${String(proxy.port)}/`, {
    headers: { host: 'web.imp.localhost' },
  });

  onTestFinished(() => {
    socket.close();
  });

  const reply = new Promise<string>((resolve) => {
    socket.addEventListener('message', (event) => {
      resolve(String(event.data));
    });
  });

  await new Promise((resolve) => {
    socket.addEventListener('open', resolve);
  });

  socket.send('woken');

  const echoed = await reply;
  const woken = await readImpByName(ctx.db, 'web');

  expect({ echoed, state: woken?.state }).toStrictEqual({ echoed: 'woken', state: 'running' });
});

test('it stops the request to the imp when the client goes away', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const reached = Promise.withResolvers<AbortSignal>();
  const aborted = Promise.withResolvers<void>();

  onTestFinished(() => {
    aborted.resolve();
  });

  const handleUpstreamRequest = async (request: Request) => {
    request.signal.addEventListener('abort', () => {
      aborted.resolve();
    });

    reached.resolve(request.signal);

    await aborted.promise;

    return new Response('late');
  };

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: handleUpstreamRequest,
  });

  ctx.stack.defer(() => upstream.stop(true));

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: upstream.port });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');

  await proxy.syncListeners();

  const client = new AbortController();

  const url = `http://127.0.0.1:${String(proxy.readImpPort(imp.id))}/slow`;
  const pending = Promise.allSettled([fetch(url, { signal: client.signal })]);

  const upstreamSignal = await reached.promise;

  client.abort();

  await waitFor(() => {
    expect(upstreamSignal.aborted).toBeTrue();
  });

  const settled = await pending;

  expect(settled).toStrictEqual([
    {
      status: 'rejected',
      reason: expect.toSatisfy(
        (reason: unknown) => reason instanceof Error && reason.name === 'AbortError',
      ),
    },
  ]);
});

// Bun prints a response body's unhandled error to the process's stderr, out
// of reach of the test runner, so the proxy runs in a child Bun whose stderr
// the test reads
test('it logs one impd.proxy line that names the imp, and nothing unhandled, when the imp’s server closes a stream', async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, '../../test-utils/services/run-cut-proxied-stream.ts'),
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  );

  onTestFinished(() => {
    child.kill();
  });

  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  // an older Bun leaves the error's code out of a fetch error's message
  expect(stdout).toMatch(
    /^INFO impd\.proxy proxy on :\d+\nWARNING impd\.proxy imp=web the upstream closed GET \/rpc\/records\/follow mid-stream: (?:ECONNRESET: )?The socket connection was closed unexpectedly\. For more information, pass `verbose: true` in the second argument to fetch\(\)\n\{"client":"ECONNRESET"\}\n$/v,
  );

  expect(stderr).toBe('');
});

test('it warns through its logger, naming the imp, when the imp’s server closes a stream', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = startStubCutStream(ctx.stack, 'data: first\n\n');
  const warning = mock(() => {});

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    log: { info: () => {}, warn: warning },
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: upstream.port });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');

  await proxy.syncListeners();

  const response = await fetch(
    `http://127.0.0.1:${String(proxy.readImpPort(imp.id))}/rpc/records/follow`,
  );

  invariant(response.body);

  const reader = response.body.getReader();

  await reader.read();

  upstream.cut();

  await Promise.allSettled([reader.read()]);

  expect(warning).toHaveBeenCalledExactlyOnceWith(
    'the upstream closed {method} {path} mid-stream: {reason}',
    {
      imp: 'web',
      method: 'GET',
      path: '/rpc/records/follow',
      reason: expect.stringMatching(
        /^(?:ECONNRESET: )?The socket connection was closed unexpectedly\./v,
      ),
    },
  );
});

test('it keeps serving an imp after the imp’s server closes a stream', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = startStubCutStream(ctx.stack, 'data: first\n\n');

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: upstream.port });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');

  await proxy.syncListeners();

  const url = `http://127.0.0.1:${String(proxy.readImpPort(imp.id))}/rpc/records/follow`;

  const cutResponse = await fetch(url);

  invariant(cutResponse.body);

  const cutReader = cutResponse.body.getReader();

  await cutReader.read();

  upstream.cut();

  await Promise.allSettled([cutReader.read()]);

  const response = await fetch(url);

  invariant(response.body);

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();

  // before the servers stop, or their reset of the answer goes unhandled
  ctx.stack.defer(() => reader.cancel());

  const first = await reader.read();

  expect(first.value).toBe('data: first\n\n');
});

test('it answers a 502 that names the port when nothing answers on the imp’s HTTP port', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: 1 });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');

  await proxy.syncListeners();

  const response = await fetch(`http://127.0.0.1:${String(proxy.readImpPort(imp.id))}/`);

  expect(response.status).toBe(502);

  const body = await response.text();

  expect(body).toInclude('web is awake, but nothing answered on port 1');
});

test('it answers a 502 when the imp’s WebSocket cannot be reached', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: 1 });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');

  await proxy.syncListeners();

  const response = await fetch(`http://127.0.0.1:${String(proxy.readImpPort(imp.id))}/socket`, {
    headers: {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',

      // any 16 bytes, base64
      'sec-websocket-key': Buffer.from('imp-test-socket!').toString('base64'),
    },
  });

  expect(response.status).toBe(502);

  const body = await response.text();

  expect(body).toInclude('The WebSocket to ws://127.0.0.1:1/socket failed: connection failed');
});

test('it answers a 502 when the imp’s WebSocket does not open in time', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const silent = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data: () => {} },
  });

  ctx.stack.defer(() => {
    silent.stop(true);
  });

  const clock = createFakeClock();

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
    upstreamSocketTimeoutMs: 50,
    startTimer: clock.schedule,
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: silent.port });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');

  await proxy.syncListeners();

  const responding = fetch(`http://127.0.0.1:${String(proxy.readImpPort(imp.id))}/socket`, {
    headers: {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',

      // any 16 bytes, base64
      'sec-websocket-key': Buffer.from('imp-test-socket!').toString('base64'),
    },
  });

  await waitFor(() => {
    expect(clock.countPending()).toBe(1);
    expect(readNextDelayMs(clock)).toBe(50);
  });

  fireNextTimer(clock);

  const response = await responding;

  expect(response.status).toBe(502);

  const body = await response.text();

  expect(body).toInclude('failed: timed out');
});

test('it warns once about a slot whose port another process holds', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const squatter = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    routes: { '/*': () => new Response('squatter') },
  });

  ctx.stack.defer(() => squatter.stop(true));

  const logs = captureImpdLogs();

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => squatter.port ?? 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  await ctx.impd.imps.createImp({ name: 'first' });
  await proxy.syncListeners();
  await proxy.syncListeners();

  expect(logs.filter((line) => line.includes('cannot listen'))).toStrictEqual([
    expect.toStartWith(`WARNING impd.proxy cannot listen on :${String(squatter.port)} for first: `),
  ]);
});

test('it warns again about a slot that could not listen once a new imp holds it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const squatter = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    routes: { '/*': () => new Response('squatter') },
  });

  ctx.stack.defer(() => squatter.stop(true));

  const first = await ctx.impd.imps.createImp({ name: 'first' });

  const slotPorts = new Map([[first.slot, squatter.port ?? 0]]);

  const logs = captureImpdLogs();

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: (slot) => slotPorts.get(slot) ?? 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  await proxy.syncListeners();

  await withNamedImp(ctx.db, 'first', ctx.impd.imps.destroyImp);
  await waitForFreeSlots(ctx.db);

  await proxy.syncListeners();
  await ctx.impd.imps.createImp({ name: 'second' });
  await proxy.syncListeners();

  expect(logs.filter((line) => line.includes('cannot listen'))).toStrictEqual([
    expect.toStartWith(`WARNING impd.proxy cannot listen on :${String(squatter.port)} for first: `),
    expect.toStartWith(
      `WARNING impd.proxy cannot listen on :${String(squatter.port)} for second: `,
    ),
  ]);
});

test('it answers a request to a moving imp with a 503 and Retry-After', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web' });

  await withNamedImp(ctx.db, 'web', ctx.impd.imps.stopImp);
  await updateImpMove(ctx.db, imp.id, 'sending');

  await proxy.syncListeners();

  const response = await fetch(`http://127.0.0.1:${String(proxy.readImpPort(imp.id))}/`);

  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBe('30');
});

test('it sends a request for the host label of an imp in a project to that imp, and a request for its bare name to none', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    routes: { '/*': () => new Response('the shop imp') },
  });

  ctx.stack.defer(() => upstream.stop(true));

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'pr-142', project: 'shop', httpPort: upstream.port },
  );

  const url = `http://127.0.0.1:${String(proxy.port)}/`;

  const labelled = await fetch(url, { headers: { host: 'pr-142--shop.imp.localhost' } });
  const bare = await fetch(url, { headers: { host: 'pr-142.imp.localhost' } });

  expect([labelled.status, await labelled.text()]).toStrictEqual([200, 'the shop imp']);
  expect(bare.status).toBe(404);
});

test('it sends a request for the bare name to the imp with no project, though an imp in a project shares the name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const plain = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    routes: { '/*': () => new Response('no project') },
  });

  const shop = Bun.serve({
    port: 0,
    hostname: '127.0.0.2',
    routes: { '/*': () => new Response('in shop') },
  });

  ctx.stack.defer(() => plain.stop(true));
  ctx.stack.defer(() => shop.stop(true));

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'pr-142', httpPort: plain.port },
  );

  const inShop = await ctx.impd.imps.createImp({
    name: 'pr-142',
    project: 'shop',
    httpPort: shop.port,
  });

  await updateImpAddress(ctx.db, inShop.id, '127.0.0.2');

  const url = `http://127.0.0.1:${String(proxy.port)}/`;

  const bare = await fetch(url, { headers: { host: 'pr-142.imp.localhost' } });
  const labelled = await fetch(url, { headers: { host: 'pr-142--shop.imp.localhost' } });

  expect([await bare.text(), await labelled.text()]).toStrictEqual(['no project', 'in shop']);
});

test('it sends a request to the imp a route authorized, though another imp holds the label by then', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const plain = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    routes: { '/*': () => new Response('holds the label now') },
  });

  const shop = Bun.serve({
    port: 0,
    hostname: '127.0.0.2',
    routes: { '/*': () => new Response('the authorized imp') },
  });

  ctx.stack.defer(() => plain.stop(true));
  ctx.stack.defer(() => shop.stop(true));

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'pr-142--shop', httpPort: plain.port },
  );

  const inShop = await ctx.impd.imps.createImp({
    name: 'forge',
    project: 'shop',
    httpPort: shop.port,
  });

  await updateImpAddress(ctx.db, inShop.id, '127.0.0.2');

  const listener = proxy.listen({
    port: 0,
    hostname: '127.0.0.1',
    route: () => buildMockImpRoute({ id: inShop.id, label: 'pr-142--shop', isStill: () => true }),
  });

  ctx.stack.defer(() => listener.close('now'));

  const response = await fetch(`http://127.0.0.1:${String(listener.port)}/`);
  const body = await response.text();

  expect(body).toBe('the authorized imp');
});

test('it closes the port of a destroyed imp with no sync', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await seedLoopbackImp(ctx, { name: 'box', httpPort: 1 });

  await waitFor(() => {
    expect(ctx.impd.proxy.readImpPort(imp.id)).toBeNumber();
  });

  const port = ctx.impd.proxy.readImpPort(imp.id);

  await withNamedImp(ctx.db, 'box', ctx.impd.imps.destroyImp);

  await waitFor(() => {
    expect(ctx.impd.proxy.readImpPort(imp.id)).toBeNull();
  });

  await expect(fetch(`http://127.0.0.1:${String(port)}/`)).rejects.toThrow();
});

test('it answers 404 on the slot listener of a destroyed imp, and the imp that takes its slot sees no request', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const seen: string[] = [];

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      seen.push(request.url);

      return new Response('replacement');
    },
  });

  ctx.stack.defer(() => upstream.stop(true));

  // the proxy hears of no change, so the old listener is still open
  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
    followImps: () => () => {},
  });

  ctx.stack.defer(() => proxy.stop());

  const old = await seedLoopbackImp(ctx, { name: 'box', httpPort: 1 });

  await proxy.syncListeners();

  const oldPort = proxy.readImpPort(old.id);

  invariant(oldPort !== null);

  await withNamedImp(ctx.db, 'box', ctx.impd.imps.destroyImp);
  await waitForFreeSlots(ctx.db);

  const replacement = await seedLoopbackImp(ctx, { name: 'box', httpPort: upstream.port });
  const response = await fetch(`http://127.0.0.1:${String(oldPort)}/`);

  expect(replacement.slot).toBe(old.slot);
  expect(response.status).toBe(404);
  expect(seen).toStrictEqual([]);
});

test('it serves an imp that moved to another project on its slot listener under the new host label', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response('imp'),
  });

  ctx.stack.defer(() => upstream.stop(true));

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const imp = await seedLoopbackImp(ctx, { name: 'web', httpPort: upstream.port });

  await proxy.syncListeners();

  await updateImpSettings(ctx.db, imp.id, {
    cpu: imp.cpu,
    vcpus: imp.vcpus,
    httpPort: imp.httpPort,
    project: 'shop',
  });

  await proxy.syncListeners();

  const port = proxy.readImpPort(imp.id);

  invariant(port !== null);

  const response = await fetch(`http://127.0.0.1:${String(port)}/`);
  const body = await response.text();

  expect(body).toBe('imp');
});

test('it serves no other imp on a slot listener whose imp left the host label that imp now holds', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const seen: string[] = [];

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      seen.push(request.url);

      return new Response('taker');
    },
  });

  ctx.stack.defer(() => upstream.stop(true));

  // the proxy hears of no change, so the old listener is still open
  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
    followImps: () => () => {},
  });

  ctx.stack.defer(() => proxy.stop());

  await ctx.impd.imps.createImp({ name: 'web' });

  // a loopback address would clash with the taker's
  const mover = await readImpByName(ctx.db, 'web');

  invariant(mover !== undefined);

  await proxy.syncListeners();

  const port = proxy.readImpPort(mover.id);

  invariant(port !== null);

  await updateImpSettings(ctx.db, mover.id, {
    cpu: mover.cpu,
    vcpus: mover.vcpus,
    httpPort: mover.httpPort,
    project: 'shop',
  });

  await seedLoopbackImp(ctx, { name: 'web', httpPort: upstream.port });

  const response = await fetch(`http://127.0.0.1:${String(port)}/`);

  expect({ status: response.status, seen }).toStrictEqual({ status: 404, seen: [] });
});

test('it finds an imp that was created a moment ago', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = startStubHeaderEcho(ctx.stack);

  // the proxy hears of no change, as when a request comes before the news of the create
  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
    followImps: () => () => {},
  });

  ctx.stack.defer(() => proxy.stop());

  await proxy.syncListeners();

  await seedLoopbackImp(ctx, { name: 'fresh', httpPort: upstream.port });

  const response = await fetch(`http://127.0.0.1:${String(proxy.port)}/`, {
    headers: { host: 'fresh.imp.localhost' },
  });

  expect(response.status).toBe(200);
});

test('it reads the imps again for each label it does not know', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
    followImps: () => () => {},
  });

  ctx.stack.defer(() => proxy.stop());

  await proxy.syncListeners();
  await proxy.findLabel('typo');

  const imp = await ctx.impd.imps.createImp({ name: 'fresh' });
  const found = await proxy.findLabel('fresh');

  expect(found?.id).toBe(imp.id);
});

test('#findKnownLabel finds an imp the proxy follows, and reads no imps for a label it lacks', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const web = await ctx.impd.imps.createImp({ name: 'web' });

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
    followImps: () => () => {},
  });

  ctx.stack.defer(() => proxy.stop());

  await proxy.syncListeners();
  await ctx.impd.imps.createImp({ name: 'unfollowed' });

  const found = ['web', 'unfollowed'].map((label) => proxy.findKnownLabel(label)?.id);

  expect(found).toStrictEqual([web.id, undefined]);
});

test('it ends the connections of every way in when it stops', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = startStubHeaderEcho(ctx.stack);

  const imp = await seedLoopbackImp(ctx, { name: 'web', httpPort: upstream.port });

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  await proxy.syncListeners();

  const path = join(ctx.dataDir, 'web.sock');

  proxy.listen({ unix: path, route: () => buildMockImpRoute({ id: imp.id, label: 'web' }) });

  const sockets = {
    name: new WebSocket(`ws://127.0.0.1:${String(proxy.port)}/`, {
      headers: { host: 'web.imp.localhost' },
    }),
    port: new WebSocket(`ws://127.0.0.1:${String(proxy.readImpPort(imp.id))}/`),
    unix: new WebSocket(`ws+unix://${path}:/`),
  };

  await waitFor(() => {
    expect(Object.values(sockets)).toSatisfyAll(
      (socket: WebSocket) => socket.readyState === WebSocket.OPEN,
    );
  });

  await proxy.stop();

  await waitFor(() => {
    expect(Object.values(sockets)).toSatisfyAll(
      (socket: WebSocket) => socket.readyState === WebSocket.CLOSED,
    );
  });
});

test('it opens no listener once it has stopped', async () => {
  const ctx = await setupTest();

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  await proxy.stop();

  expect(() =>
    proxy.listen({ port: 0, route: () => buildMockImpRoute({ id: 'imp-1', label: 'web' }) }),
  ).toThrow();
});

test('it frees a slot whose client has stopped reading', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const chunks = { sent: 0, seen: 0 };

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () =>
      new Response(
        new ReadableStream({
          pull: async (stream) => {
            chunks.sent += 1;

            stream.enqueue(new Uint8Array(64 * 1024));

            await setImmediate();
          },
        }),
      ),
  });

  ctx.stack.defer(() => upstream.stop(true));

  const imp = await seedLoopbackImp(ctx, { name: 'web', httpPort: upstream.port });

  const client = await Bun.connect({
    hostname: '127.0.0.1',
    port: ctx.impd.proxy.port ?? 0,
    socket: {
      open: (socket) => {
        socket.write('GET / HTTP/1.1\r\nHost: web.imp.localhost\r\n\r\n');
      },
      data: (socket) => {
        socket.pause();
      },
    },
  });

  ctx.stack.defer(() => {
    client.terminate();
  });

  // every buffer on the way is full once the imp's app sends no more between two looks
  await waitFor(
    () => {
      const seen = chunks.seen;

      chunks.seen = chunks.sent;

      expect(chunks.sent).toBeGreaterThan(0);
      expect(seen).toBe(chunks.sent);
    },
    { intervalMs: 100 },
  );

  const [lease] = await listSlotLeases(ctx.db);

  invariant(lease !== undefined);

  await ctx.impd.imps.guestNetwork.releaseSlot(lease);

  expect(ctx.impd.imps.tracker.count(imp.id)).toBe(0);
});

test('it ends every connection to a freed slot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = startStubHeaderEcho(ctx.stack);

  const imp = await seedLoopbackImp(ctx, { name: 'web', httpPort: upstream.port });

  await waitFor(() => {
    expect(ctx.impd.proxy.readImpPort(imp.id)).toBeNumber();
  });

  const path = join(ctx.dataDir, 'web.sock');

  const listener = ctx.impd.proxy.listen({
    unix: path,
    route: () => buildMockImpRoute({ id: imp.id, label: 'web' }),
  });

  ctx.stack.defer(() => listener.close('now'));

  const sockets = {
    name: new WebSocket(`ws://127.0.0.1:${String(ctx.impd.proxy.port)}/`, {
      headers: { host: 'web.imp.localhost' },
    }),
    port: new WebSocket(`ws://127.0.0.1:${String(ctx.impd.proxy.readImpPort(imp.id))}/`),
    unix: new WebSocket(`ws+unix://${path}:/`),
  };

  await waitFor(() => {
    expect(ctx.impd.imps.tracker.count(imp.id)).toBe(3);

    expect(Object.values(sockets)).toSatisfyAll(
      (socket: WebSocket) => socket.readyState === WebSocket.OPEN,
    );
  });

  const [lease] = await listSlotLeases(ctx.db);

  invariant(lease !== undefined);

  await ctx.impd.imps.guestNetwork.releaseSlot(lease);

  const usesOnceFreed = ctx.impd.imps.tracker.count(imp.id);

  await waitFor(() => {
    expect(Object.values(sockets)).toSatisfyAll(
      (socket: WebSocket) => socket.readyState === WebSocket.CLOSED,
    );
  });

  expect(usesOnceFreed).toBe(0);
});

test('it keeps an imp’s port open while its lease is replaced', async () => {
  const freeing = Promise.withResolvers<void>();
  const freed = Promise.withResolvers<void>();

  // holds the slot after the proxy has let it go
  const holdSlot = () => {
    freeing.resolve();

    return freed.promise;
  };

  const ctx = await setupTest(
    {},
    { startParts: [{ name: 'traffic', hooks: { afterSlotFreed: holdSlot } }] },
  );

  await ctx.createTestImage('ubuntu');

  const upstream = startStubHeaderEcho(ctx.stack);

  const imp = await seedLoopbackImp(ctx, { name: 'web', httpPort: upstream.port });

  await waitFor(() => {
    expect(ctx.impd.proxy.readImpPort(imp.id)).toBeNumber();
  });

  const port = ctx.impd.proxy.readImpPort(imp.id);

  const [lease] = await listSlotLeases(ctx.db);

  invariant(lease !== undefined);

  const releasing = ctx.impd.imps.guestNetwork.releaseSlot(lease);

  await freeing.promise;

  const response = await fetch(`http://127.0.0.1:${String(port)}/`);

  freed.resolve();

  await releasing;

  expect({
    status: response.status,
    port: ctx.impd.proxy.readImpPort(imp.id),
  }).toStrictEqual({ status: 200, port });
});

test('it names a taken port in host info', async () => {
  const squatter = Bun.serve({
    port: 0,
    routes: { '/*': () => new Response('squatter') },
  });

  onTestFinished(() => squatter.stop(true));

  const port = squatter.port;

  invariant(port !== undefined);

  const ctx = await setupTest({}, { proxyPorts: { proxy: 0, slot: () => port } });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.impd.imps.createImp({ name: 'web', project: 'shop' });

  const taken = await waitFor(async () => {
    const info = await ctx.client.system.info();

    expect(info.proxy?.failedPorts).toHaveLength(1);

    return info.proxy;
  });

  await squatter.stop(true);
  await ctx.tickers.fire('wake-proxy.ports');

  const freed = await ctx.client.system.info();

  expect({ taken, freed: freed.proxy, open: ctx.impd.proxy.readImpPort(imp.id) }).toStrictEqual({
    taken: { failedPorts: [{ port, imp: 'shop/web', error: expect.toInclude('in use') }] },
    freed: { failedPorts: [] },
    open: port,
  });
});

test('it runs no statement of its own for a request to a running imp it knows', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = startStubHeaderEcho(ctx.stack);

  const imp = await seedLoopbackImp(ctx, { name: 'web', httpPort: upstream.port });

  // the open of a real guest writes when the imp was last used
  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: { openGuest: () => Promise.resolve({ imp, wokeMs: null, end: () => {} }) },
    peers: createForwardedPeers(ctx.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  await proxy.syncListeners();

  const log = buildStatementLog(ctx.db);

  const response = await fetch(`http://127.0.0.1:${String(proxy.port)}/`, {
    headers: { host: 'web.imp.localhost' },
  });

  await response.text();

  expect({ status: response.status, statements: log.statements }).toStrictEqual({
    status: 200,
    statements: [],
  });
});

test('it gives the API the address of the socket, whatever the client’s headers say', async () => {
  const ctx = await setupTest();

  const peers = createForwardedPeers(ctx.now);
  const seen: (string | null)[] = [];

  const api = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      seen.push(redeemPeerAddress(request, '127.0.0.1', peers));

      return new Response('ok');
    },
  });

  ctx.stack.defer(() => api.stop(true));

  const proxy = startTestWakeProxy({
    config: { ...ctx.config, apiPort: api.port ?? 0 },
    db: ctx.db,
    imps: ctx.impd.imps,
    peers,
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  // each address of 127.0.0.0/8 is loopback, so this one tells the client's socket from impd's own
  const apex = proxy.listen({
    port: 0,
    hostname: '127.0.0.1',
    route: () => ({ kind: 'api' }),
  });

  ctx.stack.defer(() => apex.close('now'));

  const forged = peers.register('203.0.113.9');

  const answer = await runCommand([
    'curl',
    '--silent',
    '--noproxy',
    '',
    '--interface',
    '127.0.0.5',
    '--header',
    `${PEER_HEADER}: ${forged}`,
    '--header',
    'x-forwarded-for: 203.0.113.9',
    '--header',
    'forwarded: for=203.0.113.9',
    `http://127.0.0.1:${String(apex.port)}/rpc/system/info`,
  ]);

  expect({ answer: answer.stdout, seen }).toStrictEqual({
    answer: 'ok',
    seen: [expect.toEndWith('127.0.0.5')],
  });
});

test('it tells a public visitor nothing about the guest when its WebSocket cannot be reached', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await seedLoopbackImp(ctx, { name: 'web', httpPort: 1 });

  const listener = ctx.impd.proxy.listen({
    port: 0,
    hostname: '127.0.0.1',
    route: () => buildMockImpRoute({ id: imp.id, label: 'web', visitor: 'public' }),
  });

  ctx.stack.defer(() => listener.close('now'));

  const response = await fetch(`http://127.0.0.1:${String(listener.port)}/socket`, {
    headers: {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',

      // any 16 bytes, base64
      'sec-websocket-key': Buffer.from('imp-test-socket!').toString('base64'),
    },
  });

  const body = await response.text();

  expect(response.status).toBe(502);
  expect(body).toInclude('This site did not answer.');
  expect(body).not.toInclude('127.0.0.1');
});

test('it wakes a sleeping imp for a request to a service’s address and sends it to the service’s port', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: {
      // a wake sets the row's address back to the slot's, and the upstream listens on loopback
      openGuest: async (name, options) => {
        const running = await ctx.impd.imps.openGuest(name, options);

        return { ...running, imp: { ...running.imp, ip: '127.0.0.1' } };
      },
    },
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response('from the service'),
  });

  ctx.stack.defer(() => upstream.stop(true));

  invariant(upstream.port !== undefined);

  const imp = await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'dev', project: 'shop', httpPort: 1 },
  );

  await seedServicePort(ctx.db, imp.id, { service: 'web', port: upstream.port });

  await ctx.impd.imps.sleepImp({ id: imp.id, by: 'impd' });

  const response = await fetch(`http://127.0.0.1:${String(proxy.port)}/`, {
    headers: { host: 'web--dev--shop.imp.localhost' },
  });

  const body = await response.text();

  expect({ body, woke: response.headers.has('x-imp-wake-ms') }).toStrictEqual({
    body: 'from the service',
    woke: true,
  });
});

test('it holds a request to a service’s address until the service listens', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const port = claimFreePorts(1).take();

  const imp = await seedLoopbackImp({ db: ctx.db, imps: ctx.impd.imps }, { name: 'dev' });

  await seedServicePort(ctx.db, imp.id, { service: 'web', port });

  const answering = fetch(`http://127.0.0.1:${String(proxy.port)}/`, {
    headers: { host: 'web--dev.imp.localhost' },
  });

  await waitFor(() => {
    expect(ctx.impd.imps.tracker.count(imp.id)).toBe(1);
  });

  const upstream = Bun.serve({ port, hostname: '127.0.0.1', fetch: () => new Response('ready') });

  ctx.stack.defer(() => upstream.stop(true));

  const response = await answering;

  const answer = { status: response.status, body: await response.text() };

  expect(answer).toStrictEqual({ status: 200, body: 'ready' });
});

test('it answers a 503 with Retry-After when a service does not listen in time', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
    serviceStartTimeoutMs: 20,
  });

  ctx.stack.defer(() => proxy.stop());

  const port = claimFreePorts(1).take();

  const imp = await seedLoopbackImp({ db: ctx.db, imps: ctx.impd.imps }, { name: 'dev' });

  await seedServicePort(ctx.db, imp.id, { service: 'web', port });

  const response = await fetch(`http://127.0.0.1:${String(proxy.port)}/`, {
    headers: { host: 'web--dev.imp.localhost' },
  });

  const body = await response.text();

  expect({
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
  }).toStrictEqual({ status: 503, retryAfter: '5' });

  expect(body).toInclude(`Service web of imp dev is not listening on port ${String(port)}`);
});

test('it sends nothing to a service’s old port when the service changed while the request waited', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const ports = claimFreePorts(2);
  const oldPort = ports.take();

  const imp = await seedLoopbackImp({ db: ctx.db, imps: ctx.impd.imps }, { name: 'dev' });

  await seedServicePort(ctx.db, imp.id, { service: 'web', port: oldPort });

  const answering = fetch(`http://127.0.0.1:${String(proxy.port)}/`, {
    method: 'POST',
    body: 'for the old service',
    headers: { host: 'web--dev.imp.localhost' },
  });

  await waitFor(() => {
    expect(ctx.impd.imps.tracker.count(imp.id)).toBe(1);
  });

  await seedServicePort(ctx.db, imp.id, { service: 'web', port: ports.take() });

  const seen: string[] = [];

  const other = Bun.serve({
    port: oldPort,
    hostname: '127.0.0.1',
    fetch: (request) => {
      seen.push(request.method);

      return new Response('another program');
    },
  });

  ctx.stack.defer(() => other.stop(true));

  const response = await answering;

  expect({ status: response.status, seen }).toStrictEqual({ status: 503, seen: [] });
});

test('it serves a response even when the request activity write fails', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = startStubHeaderEcho(ctx.stack);

  const imp = await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'trail', httpPort: upstream.port },
  );

  await runSql(
    ctx.db,
    "CREATE TRIGGER refuse_activity BEFORE UPDATE OF last_request_at ON imps BEGIN SELECT RAISE(ABORT, 'activity refused'); END",
  );

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  ctx.stack.defer(() => proxy.stop());

  const response = await fetch(`http://127.0.0.1:${String(proxy.port)}/path`, {
    headers: { host: 'trail.imp.localhost' },
  });

  const answer: unknown = await response.json();

  expect(response.status).toBe(200);
  expect(answer).toMatchObject({ path: '/path' });
  expect(ctx.impd.imps.tracker.count(imp.id)).toBe(0);
});

test('it releases the use and names a service check failure after wake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const fault = buildTransactionFailure();
  const log = { info: mock(), warn: mock() };

  const proxy = startTestWakeProxy({
    config: ctx.config,
    db: fault.wrap(ctx.db),
    imps: ctx.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
    log,
  });

  ctx.stack.defer(() => proxy.stop());

  const port = claimFreePorts(1).take();

  const imp = await seedLoopbackImp({ db: ctx.db, imps: ctx.impd.imps }, { name: 'hill' });

  await seedServicePort(ctx.db, imp.id, { service: 'pub', port });

  const answering = fetch(`http://127.0.0.1:${String(proxy.port)}/`, {
    headers: { host: 'pub--hill.imp.localhost' },
  });

  await waitFor(() => {
    expect(ctx.impd.imps.tracker.count(imp.id)).toBe(1);
  });

  fault.armRead('imps');

  const server = Bun.serve({
    port,
    hostname: '127.0.0.1',
    fetch: () => new Response('unexpected'),
  });

  ctx.stack.defer(() => server.stop(true));

  const response = await answering;
  const page = await response.text();

  expect(response.status).toBe(503);
  expect(page).toContain('Could not check the service');
  expect(page).not.toContain('could not wake');

  expect(log.warn).toHaveBeenCalledWith('could not check service for {imp}: {reason}', {
    imp: 'pub--hill',
    reason: 'the database failed',
  });

  expect(ctx.impd.imps.tracker.count(imp.id)).toBe(0);
});

test('it answers 404 for a label that changed during the wake', async () => {
  const ctx = await setupTest({ IMP_SUBNET: '127.0.0.0/16' });

  await ctx.createTestImage('ubuntu');

  const httpPort = claimFreePorts(1).take();

  const imp = await ctx.impd.imps.createImp({ name: 'orchard', httpPort });

  const upstream = Bun.serve({
    port: httpPort,
    hostname: imp.ip,
    fetch: () => new Response('from the guest'),
  });

  ctx.stack.defer(() => upstream.stop(true));

  await withNamedImp(ctx.db, 'orchard', ctx.impd.imps.sleepImp);

  const wake = ctx.fake.hold('wake');

  ctx.stack.defer(wake.release);

  const answering = fetch(`http://127.0.0.1:${String(ctx.impd.proxy.port)}/`, {
    headers: { host: 'orchard.imp.localhost' },
  });

  await wake.reached;

  const waking = await readImpByName(ctx.db, 'orchard');

  invariant(waking !== undefined);

  await updateImpSettings(ctx.db, imp.id, { ...waking, project: 'new-project' });

  wake.release();

  const response = await answering;

  await response.text();

  expect({ status: response.status, uses: ctx.impd.imps.tracker.count(imp.id) }).toStrictEqual({
    status: 404,
    uses: 0,
  });
});

test('it probes and forwards to the service port returned by the wake', async () => {
  const ctx = await setupTest({ IMP_SUBNET: '127.0.0.0/16' });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.impd.imps.createImp({ name: 'orchard' });

  const old = Bun.serve({
    port: 0,
    hostname: imp.ip,
    fetch: () => new Response('from the old service port'),
  });

  ctx.stack.defer(() => old.stop(true));

  const current = Bun.serve({
    port: 0,
    hostname: imp.ip,
    fetch: () => new Response('from the new service port'),
  });

  ctx.stack.defer(() => current.stop(true));

  const currentPort = current.port;

  invariant(old.port !== undefined && currentPort !== undefined);

  await seedServicePort(ctx.db, imp.id, { service: 'web', port: old.port });
  await withNamedImp(ctx.db, 'orchard', ctx.impd.imps.sleepImp);

  const wake = ctx.fake.hold('wake');

  ctx.stack.defer(wake.release);

  const answering = fetch(`http://127.0.0.1:${String(ctx.impd.proxy.port)}/after-wake`, {
    headers: { host: 'web--orchard.imp.localhost' },
  });

  await wake.reached;
  await seedServicePort(ctx.db, imp.id, { service: 'web', port: currentPort });

  wake.release();

  const response = await answering;

  expect({ status: response.status, body: await response.text() }).toStrictEqual({
    status: 200,
    body: 'from the new service port',
  });
});

test('it closes a pending upstream WebSocket when the client disconnects', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const connected = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();

  const upstream = Bun.listen({
    port: 0,
    hostname: '127.0.0.1',
    socket: {
      open: () => {
        connected.resolve();
      },
      data: () => {},
      close: () => {
        closed.resolve();
      },
    },
  });

  ctx.stack.defer(() => {
    upstream.stop(true);
  });

  const imp = await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'orchard', httpPort: upstream.port },
  );

  const client = new AbortController();

  const responding = Promise.allSettled([
    fetch(`http://127.0.0.1:${String(ctx.impd.proxy.port)}/socket`, {
      signal: client.signal,
      headers: {
        host: 'orchard.imp.localhost',
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': Buffer.from('imp-test-socket!').toString('base64'),
      },
    }),
  ]);

  await connected.promise;

  client.abort();

  const [settled] = await Promise.all([responding, closed.promise]);

  expect({ settled, uses: ctx.impd.imps.tracker.count(imp.id) }).toStrictEqual({
    settled: [{ status: 'rejected', reason: expect.objectContaining({ name: 'AbortError' }) }],
    uses: 0,
  });
});

test('it closes both sides of an active WebSocket when its route ends', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstreamClosed = Promise.withResolvers<void>();

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request, server) =>
      server.upgrade(request) ? undefined : new Response(null, { status: 400 }),
    websocket: {
      open: (socket) => {
        socket.send('from the guest');
      },
      close: () => {
        upstreamClosed.resolve();
      },
      message: () => {},
    },
  });

  ctx.stack.defer(() => upstream.stop(true));

  const imp = await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'orchard', httpPort: upstream.port },
  );

  const until = new AbortController();

  const release = mock(() => {});

  const listener = ctx.impd.proxy.listen({
    port: 0,
    hostname: '127.0.0.1',
    route: () =>
      buildMockImpRoute({
        id: imp.id,
        label: 'orchard',
        visitor: 'public',
        until: until.signal,
        release,
      }),
  });

  ctx.stack.defer(() => listener.close('now'));

  const client = new WebSocket(`ws://127.0.0.1:${String(listener.port)}/`);

  ctx.stack.defer(() => {
    client.close();
  });

  const message = Promise.withResolvers<string>();
  const clientClosed = Promise.withResolvers<void>();

  client.addEventListener(
    'message',
    (event) => {
      message.resolve(String(event.data));
    },
    { once: true },
  );

  client.addEventListener(
    'close',
    () => {
      clientClosed.resolve();
    },
    { once: true },
  );

  const greeting = await message.promise;

  const before = ctx.impd.imps.tracker.count(imp.id);

  until.abort();

  await Promise.all([upstreamClosed.promise, clientClosed.promise]);

  expect({
    greeting,
    before,
    after: ctx.impd.imps.tracker.count(imp.id),
    releases: release.mock.calls.length,
  }).toStrictEqual({
    greeting: 'from the guest',
    before: 1,
    after: 0,
    releases: 1,
  });
});

test('it cuts a streamed HTTP response when its route ends', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstreamClosed = Promise.withResolvers<void>();

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      request.signal.addEventListener(
        'abort',
        () => {
          upstreamClosed.resolve();
        },
        { once: true },
      );

      return new Response(
        new ReadableStream({
          start: (stream) => {
            stream.enqueue(new TextEncoder().encode('from the guest\n'));
          },
        }),
      );
    },
  });

  ctx.stack.defer(() => upstream.stop(true));

  const imp = await seedLoopbackImp(
    { db: ctx.db, imps: ctx.impd.imps },
    { name: 'orchard', httpPort: upstream.port },
  );

  const until = new AbortController();

  const listener = ctx.impd.proxy.listen({
    port: 0,
    hostname: '127.0.0.1',
    route: () => buildMockImpRoute({ id: imp.id, label: 'orchard', until: until.signal }),
  });

  ctx.stack.defer(() => listener.close('now'));

  const response = await fetch(`http://127.0.0.1:${String(listener.port)}/`);

  const reader = response.body?.getReader();

  invariant(reader !== undefined);

  const first = await reader.read();

  const firstChunk: unknown = first.value;

  invariant(firstChunk instanceof Uint8Array);

  until.abort();

  const [tail] = await Promise.all([Promise.allSettled([reader.read()]), upstreamClosed.promise]);

  expect({
    first: new TextDecoder().decode(firstChunk),
    tail: tail[0]?.status,
    uses: ctx.impd.imps.tracker.count(imp.id),
  }).toStrictEqual({ first: 'from the guest\n', tail: 'rejected', uses: 0 });
});
