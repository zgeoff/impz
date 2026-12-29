import { expect, onTestFinished, test } from 'bun:test';
import { connect } from 'node:tls';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { wireWakeProxy as startWakeProxy } from '../../impd/start-impd-listeners';
import { readImpById, readImpByName, updateImpAddress } from '../../platform/db/list-imps';
import { readPublicImp } from '../../platform/db/read-public-imp';
import { createMockCertificate } from '../../test-utils/network/create-mock-certificate';
import { startStubHeaderEcho } from '../../test-utils/network/start-stub-header-echo';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { seedImpExposure } from '../../test-utils/platform/seed-imp-exposure';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { createForwardedPeers } from '../proxy/forwarded-peers';
import { buildCredentialHash, createPublicScope } from './build-credential-hash';
import { createHttpsListeners } from './https-listeners';
import { createPublicLimits } from './public-limits';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const db = harness.db;
  const impd = harness.impd;
  const echo = startStubHeaderEcho(stack);

  const proxy = startWakeProxy({
    config: { ...harness.config, apiPort: echo.port },
    db,
    imps: {
      // a wake sets the row's address back to the slot's, and the echo listens on loopback
      openGuest: async (name, options) => {
        const running = await impd.imps.openGuest(name, options);

        return { ...running, imp: { ...running.imp, ip: '127.0.0.1' } };
      },
    },
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  stack.defer(() => proxy.stop());

  return {
    db,
    impd,
    stack,
    echo,
    proxy,
    now: harness.now,
    createTestImage: harness.createTestImage,
  };
}

test('it listens on nothing before the first certificate', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  expect(listeners.readPorts()).toStrictEqual({ https: null, http: null });
});

test('it sends the bare domain to the API over https', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/health`, {
    headers: { host: 'imp.test' },
    tls: { rejectUnauthorized: false },
  });

  const body: unknown = await response.json();

  expect(body).toStrictEqual({
    path: '/health',
    proto: 'https',
    host: 'imp.test',
    cookie: null,
    authorization: null,
    forwardedFor: '127.0.0.1',
    forwarded: null,
    realIp: null,
    forwardedHost: 'imp.test',
  });
});

test('it takes one label in front of the domain as an imp, even one named like the domain', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: { host: 'imp.imp.test' },
    tls: { rejectUnauthorized: false },
  });

  expect(response.status).toBe(404);

  const body = await response.text();

  expect(body).toInclude('There is no imp named imp.');
});

test('it answers two labels in front of the domain with a 404 that says how', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: { host: 'a.b.imp.test' },
    tls: { rejectUnauthorized: false },
  });

  expect(response.status).toBe(404);

  const body = await response.text();

  expect(body).toInclude('Use https://&lt;imp&gt;.imp.test/.');
});

test('it answers another domain with a 404', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: { host: 'box.imp.localhost' },
    tls: { rejectUnauthorized: false },
  });

  expect(response.status).toBe(404);
});

test('it hands the dashboard session to the API on the bare domain', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: {
      host: 'imp.test',
      cookie: 'a=1; __Host-imp_session=v1.2.secret; imp_session=v1.2.plain',
    },
    tls: { rejectUnauthorized: false },
  });

  const body: unknown = await response.json();

  expect(body).toStrictEqual({
    path: '/',
    proto: 'https',
    host: 'imp.test',
    cookie: 'a=1; __Host-imp_session=v1.2.secret; imp_session=v1.2.plain',
    authorization: null,
    forwardedFor: '127.0.0.1',
    forwarded: null,
    realIp: null,
    forwardedHost: 'imp.test',
  });
});

test('it never hands the dashboard session to an imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: ctx.echo.port });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');

  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: {
      host: 'web.imp.test',
      cookie: 'a=1; __Host-imp_session=v1.2.secret; imp_session=v1.2.plain',
    },
    tls: { rejectUnauthorized: false },
  });

  const body: unknown = await response.json();

  expect(body).toStrictEqual({
    path: '/',
    proto: 'https',
    host: 'web.imp.test',
    cookie: 'a=1',
    authorization: null,
    forwardedFor: '127.0.0.1',
    forwarded: null,
    realIp: null,
    forwardedHost: 'web.imp.test',
  });
});

test('it redirects plain http on the domain to https on its port', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const ports = listeners.readPorts();

  const response = await fetch(`http://127.0.0.1:${String(ports.http)}/a/b?c=d`, {
    headers: { host: 'Box.imp.test' },
    redirect: 'manual',
  });

  expect(response.status).toBe(308);

  expect(response.headers.get('location')).toBe(
    `https://box.imp.test:${String(ports.https)}/a/b?c=d`,
  );
});

test('it redirects plain http on the host label of an imp in a project to https at that label', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const ports = listeners.readPorts();

  const response = await fetch(`http://127.0.0.1:${String(ports.http)}/`, {
    headers: { host: 'pr-142--shop.imp.test' },
    redirect: 'manual',
  });

  expect(response.headers.get('location')).toBe(
    `https://pr-142--shop.imp.test:${String(ports.https)}/`,
  );
});

test('it answers plain http for another domain with a 404', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`http://127.0.0.1:${String(listeners.readPorts().http)}/`, {
    headers: { host: 'evil.example' },
    redirect: 'manual',
  });

  expect(response.status).toBe(404);
});

test('it wakes no imp for plain http on the domain', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());

  await ctx.impd.imps.createImp({ name: 'web' });
  await ctx.impd.imps.sleepImp({ kind: 'name', name: 'web' });

  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`http://127.0.0.1:${String(listeners.readPorts().http)}/`, {
    headers: { host: 'web.imp.test' },
    redirect: 'manual',
  });

  await response.text();

  const web = await readImpByName(ctx.db, 'web');

  expect(web?.state).toBe('sleeping');
});

test('it serves the first certificate to a new connection', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const first = await createMockCertificate({ names: ['first.test', 'imp.test', '*.imp.test'] });

  listeners.setCertificate(first);

  const peer = await new Promise<string>((resolve, reject) => {
    const socket = connect(
      {
        host: '127.0.0.1',
        port: listeners.readPorts().https ?? 0,
        servername: 'box.imp.test',
        rejectUnauthorized: false,
      },
      () => {
        resolve(String(socket.getPeerCertificate().subject.CN));

        socket.end();
      },
    );

    socket.on('error', reject);
  });

  expect(peer).toBe('first.test');
});

test('it serves a new certificate to every new connection once it is set', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const first = await createMockCertificate({ names: ['first.test', 'imp.test', '*.imp.test'] });

  listeners.setCertificate(first);

  const second = await createMockCertificate({ names: ['second.test', 'imp.test', '*.imp.test'] });

  listeners.setCertificate(second);

  // SO_REUSEPORT would spread new connections over both listeners if the
  // old one still took any
  const peers = await Array.from({ length: 5 }).reduce<Promise<string[]>>(async (previous) => {
    const names = await previous;

    const name = await new Promise<string>((resolve, reject) => {
      const socket = connect(
        {
          host: '127.0.0.1',
          port: listeners.readPorts().https ?? 0,
          servername: 'box.imp.test',
          rejectUnauthorized: false,
        },
        () => {
          resolve(String(socket.getPeerCertificate().subject.CN));

          socket.end();
        },
      );

      socket.on('error', reject);
    });

    return [...names, name];
  }, Promise.resolve([]));

  expect(peers).toStrictEqual(Array.from({ length: 5 }, () => 'second.test'));
});

test('it keeps an open WebSocket up across a new certificate', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const first = await createMockCertificate({ names: ['first.test', 'imp.test', '*.imp.test'] });

  listeners.setCertificate(first);

  const socket = new WebSocket(`wss://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: { host: 'imp.test' },
    tls: { rejectUnauthorized: false },
  });

  onTestFinished(() => {
    socket.close();
  });

  const reply = new Promise<string>((resolve) => {
    socket.addEventListener('message', (event) => {
      resolve(String(event.data));
    });
  });

  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve);
    socket.addEventListener('error', reject);
  });

  const second = await createMockCertificate({ names: ['second.test', 'imp.test', '*.imp.test'] });

  listeners.setCertificate(second);
  socket.send('still here');

  const echoed = await reply;

  expect(echoed).toBe('still here');
});

test('it stops serving an address that goes away', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const port = listeners.readPorts().https;

  invariant(port !== null);

  listeners.setAddresses([]);

  await waitFor(async () => {
    await expect(
      fetch(`https://127.0.0.1:${String(port)}/`, {
        headers: { host: 'imp.test' },
        tls: { rejectUnauthorized: false },
      }),
    ).rejects.toThrow();
  });
});

test('it logs an address it cannot bind once', async () => {
  const ctx = await setupTest();

  const squatter = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    routes: { '/*': () => new Response('') },
  });

  ctx.stack.defer(() => squatter.stop(true));

  const logs = captureImpdLogs();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: squatter.port ?? 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);
  listeners.setAddresses(['127.0.0.1']);
  listeners.setAddresses(['127.0.0.1']);

  expect(logs.filter((line) => line.includes('cannot listen'))).toStrictEqual([
    expect.toStartWith(`WARNING impd.https cannot listen on 127.0.0.1:${String(squatter.port)}: `),
  ]);
});

test('it binds an address it could not bind once the port is free, and says so', async () => {
  const ctx = await setupTest();

  const squatter = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    routes: { '/*': () => new Response('') },
  });

  ctx.stack.defer(() => squatter.stop(true));

  const port = squatter.port ?? 0;
  const logs = captureImpdLogs();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: port,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);
  listeners.setAddresses(['127.0.0.1']);

  await squatter.stop(true);

  listeners.setAddresses(['127.0.0.1']);

  expect(logs).toContain(`INFO impd.https listening on 127.0.0.1:${String(port)}`);
});

test.each([['web.imp.test'], ['WEB.imp.test.'], ['web.imp.test:443']])(
  'it answers a tailnet-only imp on the public listener with the 404 for no imp, for Host %s',
  async (host) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const listeners = createHttpsListeners({
      proxy: ctx.proxy,
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      scope: createPublicScope((name) => readPublicImp(ctx.db, name), createPublicLimits(ctx.now)),
    });

    ctx.stack.defer(() => listeners.stop());

    await ctx.impd.imps.createImp({ name: 'web' });

    listeners.setAddresses(['127.0.0.1']);

    const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

    listeners.setCertificate(certificate);

    const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
      headers: { host },
      tls: { rejectUnauthorized: false },
    });

    expect(response.status).toBe(404);

    const body = await response.text();

    expect(body).toInclude('No public imp here.');
  },
);

test('it answers an imp that does not exist on the public listener with the same 404', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: createPublicScope((name) => readPublicImp(ctx.db, name), createPublicLimits(ctx.now)),
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: { host: 'nope.imp.test' },
    tls: { rejectUnauthorized: false },
  });

  expect(response.status).toBe(404);

  const body = await response.text();

  expect(body).toInclude('No public imp here.');
});

test('it answers the bare domain on the public listener with the 404 for no imp', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: createPublicScope((name) => readPublicImp(ctx.db, name), createPublicLimits(ctx.now)),
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: { host: 'imp.test' },
    tls: { rejectUnauthorized: false },
  });

  expect(response.status).toBe(404);

  const body = await response.text();

  expect(body).toInclude('No public imp here.');
});

test.each([
  {
    host: 'pr-142--shop.imp.test',
    status: 401,
    challenge: 'Bearer realm="pr-142--shop", charset="UTF-8"',
  },
  { host: 'pr-142.imp.test', status: 404, challenge: null },
])(
  'it answers a public imp in a project on the public listener with $status for Host $host',
  async (row) => {
    const ctx = await setupTest();

    const listeners = createHttpsListeners({
      proxy: ctx.proxy,
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      scope: createPublicScope(
        (label) => readPublicImp(ctx.db, label),
        createPublicLimits(ctx.now),
      ),
    });

    ctx.stack.defer(() => listeners.stop());

    const imp = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

    await seedImpExposure(ctx.db, imp.id, {
      auth: 'token',
      user: null,
      hash: buildCredentialHash('secret'),
    });

    listeners.setAddresses(['127.0.0.1']);

    const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

    listeners.setCertificate(certificate);

    const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
      headers: { host: row.host },
      tls: { rejectUnauthorized: false },
    });

    expect([response.status, response.headers.get('www-authenticate')]).toStrictEqual([
      row.status,
      row.challenge,
    ]);
  },
);

test.each([
  {
    host: 'pr-142--shop.imp.test',
    states: { project: 'running', bare: 'sleeping' },
  },
  {
    host: 'pr-142.imp.test',
    states: { project: 'sleeping', bare: 'running' },
  },
])('it wakes only the imp that Host $host names, given its token', async (row) => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: createPublicScope((label) => readPublicImp(ctx.db, label), createPublicLimits(ctx.now)),
  });

  ctx.stack.defer(() => listeners.stop());

  const projectImp = await seedProjectImp(ctx, {
    name: 'pr-142',
    project: 'shop',
    isRunning: true,
  });

  const bareImp = await seedProjectImp(ctx, { name: 'pr-142', isRunning: true });

  for (const imp of [projectImp, bareImp]) {
    await seedImpExposure(ctx.db, imp.id, {
      auth: 'token',
      user: null,
      hash: buildCredentialHash('secret-credential'),
    });

    await ctx.impd.imps.sleepImp({ kind: 'resolved', imp });
  }

  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: { host: row.host, authorization: 'Bearer secret-credential' },
    tls: { rejectUnauthorized: false },
  });

  await response.text();

  const project = await readImpById(ctx.db, projectImp.id);
  const bare = await readImpById(ctx.db, bareImp.id);

  expect({ project: project?.state, bare: bare?.state }).toStrictEqual(row.states);
});

test('it answers plain http for a tailnet-only imp on the public listener with a 404', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: createPublicScope((name) => readPublicImp(ctx.db, name), createPublicLimits(ctx.now)),
  });

  ctx.stack.defer(() => listeners.stop());

  await ctx.impd.imps.createImp({ name: 'web' });

  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`http://127.0.0.1:${String(listeners.readPorts().http)}/`, {
    headers: { host: 'web.imp.test' },
    redirect: 'manual',
  });

  expect(response.status).toBe(404);
});

test('it wakes no tailnet-only imp for a request on the public listener', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: createPublicScope((name) => readPublicImp(ctx.db, name), createPublicLimits(ctx.now)),
  });

  ctx.stack.defer(() => listeners.stop());

  await ctx.impd.imps.createImp({ name: 'web' });
  await ctx.impd.imps.sleepImp({ kind: 'name', name: 'web' });

  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: { host: 'web.imp.test' },
    tls: { rejectUnauthorized: false },
  });

  await response.text();

  const web = await readImpByName(ctx.db, 'web');

  expect(web?.state).toBe('sleeping');
});

test('it serves a public imp without auth on the public listener', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: createPublicScope((name) => readPublicImp(ctx.db, name), createPublicLimits(ctx.now)),
  });

  ctx.stack.defer(() => listeners.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: ctx.echo.port });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');
  await seedImpExposure(ctx.db, imp.id, { auth: 'none', user: null, hash: null });

  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/x`, {
    headers: { host: 'web.imp.test' },
    tls: { rejectUnauthorized: false },
  });

  const body: unknown = await response.json();

  expect(body).toStrictEqual({
    path: '/x',
    proto: 'https',
    host: 'web.imp.test',
    cookie: null,
    authorization: null,
    forwardedFor: '127.0.0.1',
    forwarded: null,
    realIp: null,
    forwardedHost: 'web.imp.test',
  });
});

test('it redirects plain http for a public imp to port 443', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: createPublicScope((name) => readPublicImp(ctx.db, name), createPublicLimits(ctx.now)),
  });

  ctx.stack.defer(() => listeners.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web' });

  await seedImpExposure(ctx.db, imp.id, { auth: 'none', user: null, hash: null });

  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`http://127.0.0.1:${String(listeners.readPorts().http)}/a?b=c`, {
    headers: { host: 'web.imp.test' },
    redirect: 'manual',
  });

  expect(response.status).toBe(308);
  expect(response.headers.get('location')).toBe('https://web.imp.test/a?b=c');
});

test.each([
  ['no credential', { host: 'web.imp.test' }],
  ['a wrong token', { host: 'web.imp.test', authorization: 'Bearer wrong' }],
  [
    'the token as basic auth',
    {
      host: 'web.imp.test',
      authorization: `Basic ${Buffer.from('secret-credential').toString('base64')}`,
    },
  ],
])('it asks a token imp’s caller for the token, given %s', async (_label, headers) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: createPublicScope((name) => readPublicImp(ctx.db, name), createPublicLimits(ctx.now)),
  });

  ctx.stack.defer(() => listeners.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web' });

  await seedImpExposure(ctx.db, imp.id, {
    auth: 'token',
    user: null,
    hash: buildCredentialHash('secret-credential'),
  });

  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers,
    tls: { rejectUnauthorized: false },
  });

  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe('Bearer realm="web", charset="UTF-8"');
});

test('it wakes no token imp for a request without its token', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: createPublicScope((name) => readPublicImp(ctx.db, name), createPublicLimits(ctx.now)),
  });

  ctx.stack.defer(() => listeners.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web' });

  await seedImpExposure(ctx.db, imp.id, {
    auth: 'token',
    user: null,
    hash: buildCredentialHash('secret-credential'),
  });

  await ctx.impd.imps.sleepImp({ kind: 'name', name: 'web' });

  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: { host: 'web.imp.test', authorization: 'Bearer wrong' },
    tls: { rejectUnauthorized: false },
  });

  await response.text();

  const web = await readImpByName(ctx.db, 'web');

  expect(web?.state).toBe('sleeping');
});

test('it serves a token imp given its token, without passing the token on', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: createPublicScope((name) => readPublicImp(ctx.db, name), createPublicLimits(ctx.now)),
  });

  ctx.stack.defer(() => listeners.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: ctx.echo.port });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');

  await seedImpExposure(ctx.db, imp.id, {
    auth: 'token',
    user: null,
    hash: buildCredentialHash('secret-credential'),
  });

  await ctx.impd.imps.sleepImp({ kind: 'name', name: 'web' });

  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: { host: 'web.imp.test', authorization: 'Bearer secret-credential' },
    tls: { rejectUnauthorized: false },
  });

  const body: unknown = await response.json();

  expect(body).toStrictEqual({
    path: '/',
    proto: 'https',
    host: 'web.imp.test',
    cookie: null,
    authorization: null,
    forwardedFor: '127.0.0.1',
    forwarded: null,
    realIp: null,
    forwardedHost: 'web.imp.test',
  });
});

test.each([
  ['another user', 'bob:secret-credential'],
  ['a wrong password', 'ann:secret'],
])('it asks a basic auth imp’s caller again, given %s', async (_label, credentials) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: createPublicScope((name) => readPublicImp(ctx.db, name), createPublicLimits(ctx.now)),
  });

  ctx.stack.defer(() => listeners.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web' });

  await seedImpExposure(ctx.db, imp.id, {
    auth: 'basic',
    user: 'ann',
    hash: buildCredentialHash('secret-credential'),
  });

  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: {
      host: 'web.imp.test',
      authorization: `Basic ${Buffer.from(credentials).toString('base64')}`,
    },
    tls: { rejectUnauthorized: false },
  });

  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe('Basic realm="web", charset="UTF-8"');
});

test('it serves a basic auth imp given its user and password, without passing them on', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: createPublicScope((name) => readPublicImp(ctx.db, name), createPublicLimits(ctx.now)),
  });

  ctx.stack.defer(() => listeners.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: ctx.echo.port });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');

  await seedImpExposure(ctx.db, imp.id, {
    auth: 'basic',
    user: 'ann',
    hash: buildCredentialHash('secret-credential'),
  });

  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: {
      host: 'web.imp.test',
      authorization: `Basic ${Buffer.from('ann:secret-credential').toString('base64')}`,
    },
    tls: { rejectUnauthorized: false },
  });

  const body: unknown = await response.json();

  expect(body).toStrictEqual({
    path: '/',
    proto: 'https',
    host: 'web.imp.test',
    cookie: null,
    authorization: null,
    forwardedFor: '127.0.0.1',
    forwarded: null,
    realIp: null,
    forwardedHost: 'web.imp.test',
  });
});

test('it takes no open slot and no wake for plain http on the public listener', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const limits = createPublicLimits(() => 0);

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: createPublicScope((name) => readPublicImp(ctx.db, name), limits),
  });

  ctx.stack.defer(() => listeners.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web' });

  await seedImpExposure(ctx.db, imp.id, { auth: 'none', user: null, hash: null });

  await ctx.impd.imps.sleepImp({ kind: 'name', name: 'web' });

  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const statuses = await Promise.all(
    Array.from({ length: 100 }, async () => {
      const response = await fetch(`http://127.0.0.1:${String(listeners.readPorts().http)}/`, {
        headers: { host: 'web.imp.test' },
        redirect: 'manual',
      });

      return response.status;
    }),
  );

  const releases = Array.from({ length: 64 }, () => limits.tryOpen(imp.id));
  const wakes = Array.from({ length: 10 }, () => limits.tryWake(imp.id));

  expect(statuses).toSatisfyAll((status: number) => status === 308);
  expect(releases).toSatisfyAll((release: (() => void) | null) => release !== null);
  expect(wakes).toSatisfyAll((isWoken: boolean) => isWoken);
});

test('it answers a WebSocket upgrade without the token with a 401', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: createPublicScope((name) => readPublicImp(ctx.db, name), createPublicLimits(ctx.now)),
  });

  ctx.stack.defer(() => listeners.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web' });

  await seedImpExposure(ctx.db, imp.id, {
    auth: 'token',
    user: null,
    hash: buildCredentialHash('secret-credential'),
  });

  await ctx.impd.imps.sleepImp({ kind: 'name', name: 'web' });

  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: {
      host: 'web.imp.test',
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',

      // any 16 bytes, base64
      'sec-websocket-key': Buffer.from('imp-test-socket!').toString('base64'),
    },
    tls: { rejectUnauthorized: false },
  });

  await response.text();

  const web = await readImpByName(ctx.db, 'web');

  expect(response.status).toBe(401);
  expect(web?.state).toBe('sleeping');
});

test('it replaces a public client’s forwarding headers with its own', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: createPublicScope((name) => readPublicImp(ctx.db, name), createPublicLimits(ctx.now)),
  });

  ctx.stack.defer(() => listeners.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: ctx.echo.port });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');
  await seedImpExposure(ctx.db, imp.id, { auth: 'none', user: null, hash: null });

  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: {
      host: 'web.imp.test',
      'x-forwarded-for': '198.51.100.9',
      forwarded: 'for=198.51.100.9;proto=http',
      'x-real-ip': '198.51.100.9',
      'x-forwarded-host': 'evil.example',
      'x-forwarded-proto': 'http',
    },
    tls: { rejectUnauthorized: false },
  });

  const body: unknown = await response.json();

  expect(body).toStrictEqual({
    path: '/',
    proto: 'https',
    host: 'web.imp.test',
    cookie: null,
    authorization: null,
    forwardedFor: '127.0.0.1',
    forwarded: null,
    realIp: null,
    forwardedHost: 'web.imp.test',
  });
});

test('it names neither the imp’s port nor the error on the public listener when the imp does not answer', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: createPublicScope((name) => readPublicImp(ctx.db, name), createPublicLimits(ctx.now)),
  });

  ctx.stack.defer(() => listeners.stop());

  const imp = await ctx.impd.imps.createImp({ name: 'web', httpPort: 1 });

  await updateImpAddress(ctx.db, imp.id, '127.0.0.1');
  await seedImpExposure(ctx.db, imp.id, { auth: 'none', user: null, hash: null });

  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: { host: 'web.imp.test' },
    tls: { rejectUnauthorized: false },
  });

  const page = await response.text();

  expect(response.status).toBe(502);
  expect(page).toInclude('This site did not answer.');
  expect(page).not.toInclude('port 1');
});

test('it sends the API host to the API when the API has its own host', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'dash.imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/health`, {
    headers: { host: 'dash.imp.test' },
    tls: { rejectUnauthorized: false },
  });

  const body: unknown = await response.json();

  expect(body).toMatchObject({ path: '/health', host: 'dash.imp.test' });
});

test('it answers the bare domain with a 404 when the API has its own host', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'dash.imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const response = await fetch(`https://127.0.0.1:${String(listeners.readPorts().https)}/`, {
    headers: { host: 'imp.test' },
    tls: { rejectUnauthorized: false },
  });

  expect(response.status).toBe(404);
});

test('it redirects plain http on the API host to https on the API host', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'dash.imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const ports = listeners.readPorts();

  const response = await fetch(`http://127.0.0.1:${String(ports.http)}/ui/`, {
    headers: { host: 'dash.imp.test' },
    redirect: 'manual',
  });

  expect(response.status).toBe(308);
  expect(response.headers.get('location')).toBe(`https://dash.imp.test:${String(ports.https)}/ui/`);
});

test('it warns of a listener that fails to stop, and takes the new addresses', async () => {
  const logs = captureImpdLogs();

  const listeners = createHttpsListeners({
    proxy: {
      listen: () => ({
        port: 8443,
        close: () => Promise.reject(new Error('the socket is stuck')),
      }),
      findLabel: () => Promise.resolve(undefined),
    },
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
    scope: { kind: 'tailnet' },
  });

  listeners.setAddresses(['127.0.0.1']);
  listeners.setCertificate({ keyPem: '', chainPem: '' });
  listeners.setAddresses([]);

  await waitFor(() => {
    expect(logs).toContain('WARNING impd.https cannot stop a listener: the socket is stuck');
  });

  expect(listeners.readPorts()).toStrictEqual({ https: null, http: null });
});
