import { expect, onTestFinished, test } from 'bun:test';
import { connect } from 'node:tls';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpByName, updateImpAddress } from '../../core/rows/list-imps';
import { buildHttpsTools } from '../../impd/build-https-tools';
import { withNamedImp } from '../../test-utils/core/with-named-imp';
import { createMockCertificate } from '../../test-utils/features/create-mock-certificate';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { startStubHeaderEcho } from '../../test-utils/services/start-stub-header-echo';
import { startTestWakeProxy } from '../../test-utils/services/start-test-wake-proxy';
import { createHttpsListeners } from './https-listeners';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const db = harness.db;
  const impd = harness.impd;
  const echo = startStubHeaderEcho(stack);

  const proxy = startTestWakeProxy({
    config: { ...harness.config, apiPort: echo.port },
    db,
    imps: {
      // a wake sets the row's address back to the slot's, and the echo listens on loopback
      openGuest: async (name, options) => {
        const running = await harness.imps.openGuest(name, options);

        return { ...running, imp: { ...running.imp, ip: '127.0.0.1' } };
      },
    },
    peers: impd.peers,
    ports: { proxy: 0, slot: () => 0 },
  });

  stack.defer(() => proxy.stop());

  return {
    db,
    impd,
    imps: harness.imps,
    stack,
    echo,
    proxy,
    createTestImage: harness.createTestImage,
  };
}

test('it redirects plain HTTP before the first certificate without opening a TLS listener', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 8443,
    httpPort: 0,
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const ports = listeners.readPorts();

  invariant(ports.http !== null, 'the redirect listener must open before the first certificate');

  const response = await fetch(`http://127.0.0.1:${String(ports.http)}/docs?keep=1`, {
    headers: { host: 'box.imp.test' },
    redirect: 'manual',
  });

  expect({
    httpsPort: ports.https,
    status: response.status,
    location: response.headers.get('location'),
  }).toStrictEqual({
    httpsPort: null,
    status: 308,
    location: 'https://box.imp.test:8443/docs?keep=1',
  });
});

test('it sends the bare domain to the API over https', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
  });

  ctx.stack.defer(() => listeners.stop());

  await ctx.impd.imps.createImp({ name: 'web' });

  await withNamedImp(ctx.db, 'web', ctx.imps.sleepImp);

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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: squatter.port ?? 0,
    httpPort: 0,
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

test('it names an address it cannot bind', async () => {
  const ctx = await setupTest();

  const squatter = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    routes: { '/*': () => new Response('') },
  });

  ctx.stack.defer(() => squatter.stop(true));

  const listeners = createHttpsListeners({
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: squatter.port ?? 0,
    httpPort: 0,
  });

  ctx.stack.defer(() => listeners.stop());

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);
  listeners.setAddresses(['127.0.0.1']);

  expect(listeners.readFailures()).toStrictEqual([
    { address: `127.0.0.1:${String(squatter.port)}`, error: expect.stringContaining('in use') },
  ]);
});

test('it stops naming an address it could not bind when the address goes away', async () => {
  const ctx = await setupTest();

  const squatter = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    routes: { '/*': () => new Response('') },
  });

  ctx.stack.defer(() => squatter.stop(true));

  const listeners = createHttpsListeners({
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: squatter.port ?? 0,
    httpPort: 0,
  });

  ctx.stack.defer(() => listeners.stop());

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);
  listeners.setAddresses(['127.0.0.1']);
  listeners.setAddresses([]);

  expect(listeners.readFailures()).toBeEmpty();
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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: port,
    httpPort: 0,
  });

  ctx.stack.defer(() => listeners.stop());

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);
  listeners.setAddresses(['127.0.0.1']);

  await squatter.stop(true);

  listeners.setAddresses(['127.0.0.1']);

  expect(logs).toContain(`INFO impd.https listening on 127.0.0.1:${String(port)}`);
  expect(listeners.readFailures()).toBeEmpty();
});

test('it routes by the rules it is given, and opens no port before the first certificate', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'api.imp.test',
    httpsPort: 0,
    httpPort: 0,
    routing: {
      hint: 'Nothing here.',
      redirectPort: 443,
      mayRedirect: (label) => Promise.resolve(label === 'web'),
      readRoute: (label) => Promise.resolve({ kind: 'none', hint: `asked for ${String(label)}` }),
    },
  });

  ctx.stack.defer(() => listeners.stop());
  listeners.setAddresses(['127.0.0.1']);

  const portsBefore = listeners.readPorts();

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  listeners.setCertificate(certificate);

  const ports = listeners.readPorts();

  const pages = await Promise.all(
    ['WEB.imp.test.', 'api.imp.test', 'other.example'].map(async (host) => {
      const response = await fetch(`https://127.0.0.1:${String(ports.https)}/`, {
        headers: { host },
        tls: { rejectUnauthorized: false },
      });

      return response.text();
    }),
  );

  const redirects = await Promise.all(
    ['web.imp.test', 'dev.imp.test', 'api.imp.test'].map(async (host) => {
      const response = await fetch(`http://127.0.0.1:${String(ports.http)}/a?b=c`, {
        headers: { host },
        redirect: 'manual',
      });

      return [response.status, response.headers.get('location')];
    }),
  );

  expect(portsBefore).toStrictEqual({ https: null, http: null });

  expect(pages).toStrictEqual([
    expect.stringContaining('asked for web'),
    expect.stringContaining('asked for null'),
    expect.stringContaining('Nothing here.'),
  ]);

  expect(redirects).toStrictEqual([
    [308, 'https://web.imp.test/a?b=c'],
    [404, null],
    [404, null],
  ]);
});

test('it sends the API host to the API when the API has its own host', async () => {
  const ctx = await setupTest();

  const listeners = createHttpsListeners({
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'dash.imp.test',
    httpsPort: 0,
    httpPort: 0,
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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'dash.imp.test',
    httpsPort: 0,
    httpPort: 0,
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
    ...buildHttpsTools(),
    proxy: ctx.proxy,
    domain: 'imp.test',
    apiHost: 'dash.imp.test',
    httpsPort: 0,
    httpPort: 0,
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
    ...buildHttpsTools(),
    proxy: {
      listen: () => ({
        port: 8443,
        close: () => Promise.reject(new Error('the socket is stuck')),
      }),
      findLabel: () => Promise.resolve(null),
      buildErrorPage: (status, detail) => new Response(detail, { status }),
    },
    domain: 'imp.test',
    apiHost: 'imp.test',
    httpsPort: 0,
    httpPort: 0,
  });

  listeners.setAddresses(['127.0.0.1']);
  listeners.setCertificate({ keyPem: '', chainPem: '' });
  listeners.setAddresses([]);

  await waitFor(() => {
    expect(logs).toContain('WARNING impd.https cannot stop a listener: the socket is stuck');
  });

  expect(listeners.readPorts()).toStrictEqual({ https: null, http: null });
});
