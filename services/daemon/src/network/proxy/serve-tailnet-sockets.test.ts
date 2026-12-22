import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { updateImpMove } from '../../platform/db/list-imps';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { seedLoopbackImp } from '../../test-utils/imps/seed-loopback-imp';
import { startStubHeaderEcho } from '../../test-utils/network/start-stub-header-echo';
import { runSql } from '../../test-utils/platform/run-sql';
import { buildTailnetSocketPath } from '../tailnet-names/build-tailnet-socket-path';
import { createForwardedPeers } from './forwarded-peers';
import { startWakeProxy } from './wake-proxy';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const ctx = Object.assign(harness, { stack });

  await ctx.createTestImage('ubuntu');

  const prefix = 'dev-';

  const proxy = startWakeProxy({
    config: ctx.config,
    db: ctx.db,
    imps: {
      tracker: ctx.impd.imps.tracker,
      recordRequest: ctx.impd.imps.recordRequest,

      // a wake sets the row's address back to the slot's, and the upstream listens on loopback
      requireRunning: async (name, onOpen) => {
        const running = await ctx.impd.imps.requireRunning(name, onOpen);

        return { ...running, imp: { ...running.imp, ip: '127.0.0.1' } };
      },
    },
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
    tailnetSockets: { dataDir: ctx.dataDir, prefix },
  });

  ctx.stack.defer(() => proxy.stop());

  return Object.assign(ctx, {
    proxy,
    socketPath: (impId: string, label: string) =>
      buildTailnetSocketPath(ctx.dataDir, impId, `svc:${prefix}${label}`),
  });
}

test('it serves an imp on the socket of its tailnet service, with the service’s host as the imp’s Host', async () => {
  const ctx = await setupTest();

  const upstream = startStubHeaderEcho(ctx.stack);

  const imp = await seedLoopbackImp(ctx, { name: 'box', httpPort: upstream.port });

  await ctx.proxy.syncListeners();

  const response = await fetch('http://localhost/x', {
    unix: ctx.socketPath(imp.id, 'box'),
    headers: {
      host: 'localhost',
      'x-forwarded-host': 'dev-box.tail1234.ts.net',
      'x-forwarded-for': '100.101.1.2',
    },
  });

  const echoed = await response.json();

  expect(echoed).toMatchObject({
    path: '/x',
    host: 'dev-box.tail1234.ts.net',
    forwardedHost: 'dev-box.tail1234.ts.net',
    forwardedFor: '100.101.1.2',
  });
});

test('it wakes an asleep imp on a request to its socket', async () => {
  const ctx = await setupTest();

  const upstream = startStubHeaderEcho(ctx.stack);

  const imp = await seedLoopbackImp(ctx, { name: 'box', httpPort: upstream.port });

  await ctx.impd.imps.sleepImp({ kind: 'name', name: 'box' });
  await ctx.proxy.syncListeners();

  const response = await fetch('http://localhost/', {
    unix: ctx.socketPath(imp.id, 'box'),
    headers: { 'x-forwarded-host': 'dev-box.tail1234.ts.net' },
  });

  await response.text();

  expect(response.headers.get('x-imp-wake-ms')).toMatch(/^\d+$/v);
});

test('it upgrades a WebSocket on the socket of an imp’s tailnet service', async () => {
  const ctx = await setupTest();

  const upstream = startStubHeaderEcho(ctx.stack);

  const imp = await seedLoopbackImp(ctx, { name: 'box', httpPort: upstream.port });

  await ctx.proxy.syncListeners();

  const socket = new WebSocket(`ws+unix://${ctx.socketPath(imp.id, 'box')}:/`, {
    headers: { 'x-forwarded-host': 'dev-box.tail1234.ts.net' },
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

  socket.send('hello');

  const echoed = await reply;

  expect(echoed).toBe('hello');
});

test('it refuses a connection to the socket of a destroyed imp, and the imp that takes its slot sees no request', async () => {
  const ctx = await setupTest();

  const replacement: string[] = [];

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      replacement.push(request.url);

      return new Response('replacement');
    },
  });

  ctx.stack.defer(() => upstream.stop(true));

  const old = await seedLoopbackImp(ctx, { name: 'box', httpPort: 1 });

  await ctx.proxy.syncListeners();

  const oldPath = ctx.socketPath(old.id, 'box');

  await ctx.impd.imps.destroyImp({ kind: 'name', name: 'box' });

  const taker = await seedLoopbackImp(ctx, { name: 'box', httpPort: upstream.port });

  await ctx.proxy.syncListeners();

  expect(taker.slot).toBe(old.slot);

  await expect(fetch('http://localhost/', { unix: oldPath })).rejects.toThrow();

  expect(replacement).toStrictEqual([]);
});

test('it answers 404 on the old socket of a destroyed imp before a listener sync runs', async () => {
  const ctx = await setupTest();

  const replacement: string[] = [];

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      replacement.push(request.url);

      return new Response('replacement');
    },
  });

  ctx.stack.defer(() => upstream.stop(true));

  const old = await seedLoopbackImp(ctx, { name: 'box', httpPort: 1 });

  await ctx.proxy.syncListeners();
  await ctx.impd.imps.destroyImp({ kind: 'name', name: 'box' });

  await seedLoopbackImp(ctx, { name: 'box', httpPort: upstream.port });

  const response = await fetch('http://localhost/', { unix: ctx.socketPath(old.id, 'box') });

  expect(response.status).toBe(404);
  expect(replacement).toStrictEqual([]);
});

test('it syncs the listeners of the imps when the sockets folder cannot be made', async () => {
  const ctx = await setupTest();
  const imp = await seedLoopbackImp(ctx, { name: 'box', httpPort: 1 });

  // a file where the parent of the sockets folder belongs
  await rm(join(ctx.dataDir, 'tailnet-names'), { recursive: true, force: true });
  await writeFile(join(ctx.dataDir, 'tailnet-names'), '');

  await ctx.proxy.syncListeners();

  expect(ctx.proxy.readImpPort(imp.id)).toBeNumber();
  expect(ctx.proxy.readSocketPath(imp.id)).toBeNull();
});

test('it stops the socket of an imp that moves away', async () => {
  const ctx = await setupTest();
  const imp = await seedLoopbackImp(ctx, { name: 'box', httpPort: 1 });

  await ctx.proxy.syncListeners();

  await updateImpMove(ctx.db, imp.id, 'sending');

  await ctx.proxy.syncListeners();

  expect(ctx.proxy.readSocketPath(imp.id)).toBeNull();
});

test('it stops the socket of an imp whose service name changes, and serves the new one', async () => {
  const ctx = await setupTest();
  const imp = await seedLoopbackImp(ctx, { name: 'box', httpPort: 1 });

  await ctx.proxy.syncListeners();

  const before = ctx.proxy.readSocketPath(imp.id);

  await runSql(ctx.db, `UPDATE imps SET name = 'crate' WHERE id = '${imp.id}'`);

  await ctx.proxy.syncListeners();

  expect(before).toBe(ctx.socketPath(imp.id, 'box'));
  expect(ctx.proxy.readSocketPath(imp.id)).toBe(ctx.socketPath(imp.id, 'crate'));

  await expect(fetch('http://localhost/', { unix: String(before) })).rejects.toThrow();
});

test('it answers 404 on a socket whose path is no longer the imp’s current one', async () => {
  const ctx = await setupTest();

  const upstream = startStubHeaderEcho(ctx.stack);

  const imp = await seedLoopbackImp(ctx, { name: 'box', httpPort: upstream.port });

  await ctx.proxy.syncListeners();

  const before = ctx.socketPath(imp.id, 'box');

  await runSql(ctx.db, `UPDATE imps SET name = 'crate' WHERE id = '${imp.id}'`);

  const response = await fetch('http://localhost/', { unix: before });

  expect(response.status).toBe(404);
});

test('it answers 404 on the old name’s socket once an update moves the imp to another project', async () => {
  const ctx = await setupTest();

  const upstream = startStubHeaderEcho(ctx.stack);

  const imp = await seedLoopbackImp(ctx, { name: 'box', httpPort: upstream.port });

  await ctx.proxy.syncListeners();

  await ctx.impd.imps.updateImp(
    { kind: 'resolved', imp },
    { project: 'shop' },
    toImpAttributes(imp),
  );

  const response = await fetch('http://localhost/', { unix: ctx.socketPath(imp.id, 'box') });

  expect(response.status).toBe(404);
});

test('it closes the old name’s socket and serves the new one once an update moves the imp to another project', async () => {
  const ctx = await setupTest();
  const imp = await seedLoopbackImp(ctx, { name: 'box', httpPort: 1 });

  await ctx.proxy.syncListeners();

  await ctx.impd.imps.updateImp(
    { kind: 'resolved', imp },
    { project: 'shop' },
    toImpAttributes(imp),
  );

  await ctx.proxy.syncListeners();

  expect(ctx.proxy.readSocketPath(imp.id)).toBe(ctx.socketPath(imp.id, 'box--shop'));

  await expect(
    fetch('http://localhost/', { unix: ctx.socketPath(imp.id, 'box') }),
  ).rejects.toThrow();
});

test('it ends a connection through the socket on closeImp and serves a socket on the same path at the next sync', async () => {
  const ctx = await setupTest();

  const upstream = startStubHeaderEcho(ctx.stack);

  const imp = await seedLoopbackImp(ctx, { name: 'box', httpPort: upstream.port });

  await ctx.proxy.syncListeners();

  const path = ctx.socketPath(imp.id, 'box');

  const socket = new WebSocket(`ws+unix://${path}:/`);

  onTestFinished(() => {
    socket.close();
  });

  await new Promise((resolve) => {
    socket.addEventListener('open', resolve);
  });

  const closed = new Promise((resolve) => {
    socket.addEventListener('close', resolve);
  });

  // the imp moved out of its project and back, so a sync that runs now finds the path unchanged
  await ctx.proxy.closeImp(imp.id);

  await closed;

  await ctx.proxy.syncListeners();

  const response = await fetch('http://localhost/x', { unix: path });

  expect([ctx.proxy.readSocketPath(imp.id), response.status]).toStrictEqual([path, 200]);
});

test('it binds a socket over the file a killed impd left', async () => {
  const ctx = await setupTest();
  const imp = await seedLoopbackImp(ctx, { name: 'box', httpPort: 1 });

  const path = ctx.socketPath(imp.id, 'box');

  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, 'left by a killed process');

  await ctx.proxy.syncListeners();

  expect(ctx.proxy.readSocketPath(imp.id)).toBe(path);
});

test('it removes a file from the sockets folder that no imp owns', async () => {
  const ctx = await setupTest();
  const imp = await seedLoopbackImp(ctx, { name: 'box', httpPort: 1 });

  const folder = dirname(ctx.socketPath(imp.id, 'box'));
  const stray = join(folder, `${'0'.repeat(32)}.sock`);

  await mkdir(folder, { recursive: true });
  await writeFile(stray, '');

  await ctx.proxy.syncListeners();

  const left = await readdir(folder);

  expect(left).toStrictEqual([basename(ctx.socketPath(imp.id, 'box'))]);
});
