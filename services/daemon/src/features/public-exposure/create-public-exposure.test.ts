import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import { HttpResponse, http } from 'msw';
import invariant from 'tiny-invariant';
import type { LoggedDatabase } from '../../core/events/open-imp-database';
import type { ImpID } from '../../core/tables/types';
import { buildHttpsTools } from '../../impd/build-https-tools';
import { openHostDatabase } from '../../impd/open-host-database';
import { seedLoopbackImp } from '../../test-utils/core/seed-loopback-imp';
import { createMockCertificate } from '../../test-utils/features/create-mock-certificate';
import { createUbuntuImage, setupMoveHosts } from '../../test-utils/features/create-move-hosts';
import { createStubCloudflareApi } from '../../test-utils/features/create-stub-cloudflare-api';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { createUnmigratedDatabase } from '../../test-utils/platform/create-unmigrated-database';
import { runReleasedMigrations } from '../../test-utils/platform/run-released-migrations';
import { runSql } from '../../test-utils/platform/run-sql';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { seedServicePort } from '../../test-utils/platform/seed-service-port';
import { startStubHeaderEcho } from '../../test-utils/services/start-stub-header-echo';
import { createCertStore } from '../https/acme/cert-store';
import { buildCredentialHash } from './build-credential-hash';
import { createTestExposureStore } from './test-utils/create-test-exposure-store';
import { seedImpExposure } from './test-utils/seed-imp-exposure';

interface Visit {
  readonly headers?: Readonly<Record<string, string>>;
  readonly path?: string;
}

// impd with a public address, which serves imp.test over HTTPS to the internet and the tailnet
async function setupTest(options: Parameters<typeof startTestImpd>[1] = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'imp-public-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  createCertStore(dataDir, buildHttpsTools()).writeCertificate(certificate);

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(
    ...api.handlers,
    http.get('https://acme-v02.api.letsencrypt.org/directory', () => HttpResponse.error()),
  );

  await api.zones.create({ id: 'z1', name: 'imp.test' });

  const claimed = claimFreePorts(4);
  const publicPorts = { https: claimed.take(), http: claimed.take() };
  const tailnetPorts = { https: claimed.take(), http: claimed.take() };

  const harness = await startTestImpd(stack, {
    ...options,
    dataDir,
    env: {
      IMP_DOMAIN: 'imp.test',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'cf-token',
      IMP_PUBLIC_IP: '203.0.113.7',
      IMP_PUBLIC_HTTPS_PORT: String(publicPorts.https),
      IMP_PUBLIC_HTTP_PORT: String(publicPorts.http),
      IMP_HTTPS_PORT: String(tailnetPorts.https),
      IMP_HTTP_PORT: String(tailnetPorts.http),
      ...options.env,
    },
  });

  const exposures = await createTestExposureStore(harness.db);

  return Object.assign(harness, {
    stack,
    api,
    publicPorts,
    store: exposures.store,
    echo: startStubHeaderEcho(stack),
    visit: (host: string, visit: Visit = {}) =>
      fetch(`https://127.0.0.1:${String(publicPorts.https)}${visit.path ?? '/'}`, {
        headers: { ...visit.headers, host },
        tls: { rejectUnauthorized: false },
      }),
    visitTailnet: (host: string, path: string) =>
      fetch(`https://127.0.0.1:${String(tailnetPorts.https)}${path}`, {
        headers: { host },
        tls: { rejectUnauthorized: false },
      }),
    readRecordNames: () => api.readRecords().map((record) => [record.name, record.content]),

    // an awake imp whose HTTP port answers on this host's loopback
    createServedImp: async (name: string, port: number) => {
      await harness.createTestImage('ubuntu');

      return seedLoopbackImp(
        { db: harness.db, imps: harness.impd.imps },
        { name, image: 'ubuntu', httpPort: port },
      );
    },
  });
}

test('it serves an exposed imp to the internet, and stops once it is unexposed', async () => {
  const ctx = await setupTest();
  const imp = await ctx.createServedImp('web', ctx.echo.port);
  const before = await ctx.visit('web.imp.test');

  await ctx.client.imps.expose({ name: 'web', auth: 'none' });

  const records = ctx.readRecordNames();

  const response = await ctx.visit('web.imp.test', { path: '/x' });
  const body: unknown = await response.json();
  const unexposed = await ctx.client.imps.unexpose({ name: 'web' });
  const after = await ctx.visit('web.imp.test');

  expect({
    before: before.status,
    records,
    body,
    unexposed: [unexposed.id, unexposed.public],
    after: after.status,
    recordsAfter: ctx.readRecordNames(),
  }).toStrictEqual({
    before: 404,
    records: [['web.imp.test', '203.0.113.7']],
    body: {
      path: '/x',
      proto: 'https',
      host: 'web.imp.test',
      cookie: null,
      authorization: null,
      forwardedFor: '127.0.0.1',
      forwarded: null,
      realIp: null,
      forwardedHost: 'web.imp.test',
    },
    unexposed: [imp.id, undefined],
    after: 404,
    recordsAfter: [],
  });
});

test('it answers an unexpose with the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'web' });

  await ctx.client.imps.expose({ name: 'web', auth: 'token' });

  const answer = await ctx.client.imps.unexpose({ name: 'web' });
  const imp = await ctx.client.imps.get({ name: 'web' });

  // its awake time grows between the two reads
  expect(answer).toStrictEqual({ ...imp, resources: expect.any(Object) });
  expect(imp.public).toBeUndefined();
});

test('it shows a fresh credential once, and stores only its hash', async () => {
  const ctx = await setupTest();
  const imp = await ctx.createServedImp('web', ctx.echo.port);
  const first = await ctx.client.imps.expose({ name: 'web', auth: 'token' });
  const second = await ctx.client.imps.expose({ name: 'web', auth: 'token' });

  invariant(first.credential !== null && second.credential !== null);

  const stored = await ctx.store.readExposure(toTagged<ImpID>(imp.id));
  const shown = await ctx.client.imps.get({ name: 'web' });

  const old = await ctx.visit('web.imp.test', {
    headers: { authorization: `Bearer ${first.credential}` },
  });

  const current = await ctx.visit('web.imp.test', {
    headers: { authorization: `Bearer ${second.credential}` },
  });

  const echoed: unknown = await current.json();

  expect(second).toStrictEqual({
    url: 'https://web.imp.test',
    auth: 'token',
    user: null,
    credential: expect.stringMatching(/^[\w\-]{43}$/v),
  });

  expect(stored).toStrictEqual({
    auth: 'token',
    user: null,
    hash: buildCredentialHash(second.credential),
  });

  expect(shown.public).toStrictEqual({ auth: 'token' });

  expect([old.status, old.headers.get('www-authenticate')]).toStrictEqual([
    401,
    'Bearer realm="web", charset="UTF-8"',
  ]);

  // the imp never sees the credential
  expect(echoed).toMatchObject({ host: 'web.imp.test', authorization: null });
});

test.each([
  { given: {}, user: 'imp' },
  { given: { user: 'ann' }, user: 'ann' },
])('it asks a basic auth visitor for the user $user and the password', async (row) => {
  const ctx = await setupTest();

  await ctx.createServedImp('web', ctx.echo.port);

  const exposed = await ctx.client.imps.expose({ name: 'web', auth: 'basic', ...row.given });

  invariant(exposed.credential !== null);

  const refused = await ctx.visit('web.imp.test', {
    headers: {
      authorization: `Basic ${Buffer.from(`bob:${exposed.credential}`).toString('base64')}`,
    },
  });

  const served = await ctx.visit('web.imp.test', {
    headers: {
      authorization: `Basic ${Buffer.from(`${row.user}:${exposed.credential}`).toString('base64')}`,
    },
  });

  const echoed: unknown = await served.json();

  expect(exposed.user).toBe(row.user);

  expect([refused.status, refused.headers.get('www-authenticate')]).toStrictEqual([
    401,
    'Basic realm="web", charset="UTF-8"',
  ]);

  expect(echoed).toMatchObject({ host: 'web.imp.test', authorization: null });
});

test.each(['web.imp.test', 'WEB.imp.test.', 'web.imp.test:443', 'nope.imp.test', 'imp.test'])(
  'it answers Host %s with the same 404, wakes nothing and names no imp while the imp is private',
  async (host) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'web' });

    await ctx.client.imps.sleep({ name: 'web' });

    const response = await ctx.visit(host);
    const page = await response.text();
    const imp = await ctx.client.imps.get({ name: 'web' });

    expect(response.status).toBe(404);
    expect(page).toInclude('No public imp here.');
    expect(page).not.toInclude('web');
    expect(imp.state).toBe('sleeping');
  },
);

test('it never serves a service or the API', async () => {
  const ctx = await setupTest({ env: { IMP_API_HOST: 'api.imp.test' } });
  const imp = await ctx.createServedImp('dev', ctx.echo.port);

  await seedServicePort(ctx.db, imp.id, { service: 'web', port: ctx.echo.port });

  await ctx.client.imps.expose({ name: 'dev', auth: 'none' });

  const statuses = await Promise.all(
    ['dev.imp.test', 'web--dev.imp.test', 'api.imp.test'].map(async (host) => {
      const [visitor, tailnet] = await Promise.all([
        ctx.visit(host, { path: '/health' }),
        ctx.visitTailnet(host, '/health'),
      ]);

      return [visitor.status, tailnet.status];
    }),
  );

  expect(statuses).toStrictEqual([
    [200, 200],
    [404, 200],
    [404, 200],
  ]);

  expect(ctx.readRecordNames()).toStrictEqual([['dev.imp.test', '203.0.113.7']]);
});

test('it serves an imp in a project at its host label, and wakes only that imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });

  await createReadyImp(ctx.client, { name: 'pr-142' });

  // the server inside the imp
  network.use(http.get(`http://${imp.ip}:8080/`, () => new HttpResponse('from the shop')));

  const exposed = await ctx.client.imps.expose({ name: 'shop/pr-142', auth: 'none' });
  const other = await ctx.client.imps.expose({ name: 'pr-142', auth: 'token' });

  await ctx.client.imps.sleep({ name: 'shop/pr-142' });
  await ctx.client.imps.sleep({ name: 'pr-142' });

  const asked = await ctx.visit('pr-142.imp.test');
  const served = await ctx.visit('pr-142--shop.imp.test');
  const body = await served.text();
  const woken = await ctx.client.imps.get({ name: 'shop/pr-142' });
  const bare = await ctx.client.imps.get({ name: 'pr-142' });

  expect([exposed.url, other.url]).toStrictEqual([
    'https://pr-142--shop.imp.test',
    'https://pr-142.imp.test',
  ]);

  expect([asked.status, body, woken.state, bare.state]).toStrictEqual([
    401,
    'from the shop',
    'running',
    'sleeping',
  ]);
});

test.each([
  { visitor: 'a request', headers: {} },
  {
    visitor: 'a WebSocket upgrade',
    headers: {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',

      // any 16 bytes, base64
      'sec-websocket-key': Buffer.from('imp-test-socket!').toString('base64'),
    },
  },
])('it leaves an imp asleep for $visitor without its token', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'web' });

  await ctx.client.imps.expose({ name: 'web', auth: 'token' });
  await ctx.client.imps.sleep({ name: 'web' });

  const response = await ctx.visit('web.imp.test', { headers: row.headers });
  const imp = await ctx.client.imps.get({ name: 'web' });

  expect([response.status, imp.state]).toStrictEqual([401, 'sleeping']);
});

test('it replaces a visitor’s forwarding headers with its own', async () => {
  const ctx = await setupTest();

  await ctx.createServedImp('web', ctx.echo.port);
  await ctx.client.imps.expose({ name: 'web', auth: 'none' });

  const response = await ctx.visit('web.imp.test', {
    headers: {
      'x-forwarded-for': '198.51.100.9',
      forwarded: 'for=198.51.100.9;proto=http',
      'x-real-ip': '198.51.100.9',
      'x-forwarded-host': 'evil.example',
      'x-forwarded-proto': 'http',
    },
  });

  const echoed: unknown = await response.json();

  expect(echoed).toStrictEqual({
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

test('it names neither the port nor the error to a visitor when the imp does not answer', async () => {
  const ctx = await setupTest();

  await ctx.createServedImp('web', 1);
  await ctx.client.imps.expose({ name: 'web', auth: 'none' });

  const response = await ctx.visit('web.imp.test');
  const page = await response.text();

  expect(response.status).toBe(502);
  expect(page).toInclude('This site did not answer.');
  expect(page).not.toInclude('port 1');
});

test('it redirects plain http to port 443 for a public imp only', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'web' });
  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.expose({ name: 'web', auth: 'token' });

  const [web, dev] = await Promise.all(
    ['web.imp.test', 'dev.imp.test'].map((host) =>
      fetch(`http://127.0.0.1:${String(ctx.publicPorts.http)}/a?b=c`, {
        headers: { host },
        redirect: 'manual',
      }),
    ),
  );

  expect([web?.status, web?.headers.get('location'), dev?.status]).toStrictEqual([
    308,
    'https://web.imp.test/a?b=c',
    404,
  ]);
});

test('it ends an open request when the imp is taken off', async () => {
  const ctx = await setupTest();

  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () =>
      new Response(
        new ReadableStream({
          start: (stream) => {
            stream.enqueue(new TextEncoder().encode('from the guest\n'));
          },
        }),
      ),
  });

  ctx.stack.defer(() => upstream.stop(true));

  invariant(upstream.port !== undefined);

  const imp = await ctx.createServedImp('web', upstream.port);

  await ctx.client.imps.expose({ name: 'web', auth: 'none' });

  const response = await ctx.visit('web.imp.test');

  const reader = response.body?.getReader();

  invariant(reader !== undefined);

  await reader.read();

  const usesBefore = ctx.impd.imps.tracker.count(imp.id);

  await ctx.client.imps.unexpose({ name: 'web' });

  const [tail] = await Promise.allSettled([reader.read()]);

  expect([usesBefore, tail.status, ctx.impd.imps.tracker.count(imp.id)]).toStrictEqual([
    1,
    'rejected',
    0,
  ]);
});

test('it ends an open WebSocket when the imp is taken off', async () => {
  const ctx = await setupTest();
  const imp = await ctx.createServedImp('web', ctx.echo.port);

  await ctx.client.imps.expose({ name: 'web', auth: 'none' });

  const socket = new WebSocket(`wss://127.0.0.1:${String(ctx.publicPorts.https)}/`, {
    headers: { host: 'web.imp.test' },
    tls: { rejectUnauthorized: false },
  });

  ctx.stack.defer(() => {
    socket.close();
  });

  const closed = Promise.withResolvers<void>();
  const echoed = Promise.withResolvers<string>();

  socket.addEventListener('open', () => {
    socket.send('hello');
  });

  socket.addEventListener('message', (event) => {
    echoed.resolve(String(event.data));
  });

  socket.addEventListener('close', () => {
    closed.resolve();
  });

  const answer = await echoed.promise;

  await ctx.client.imps.unexpose({ name: 'web' });

  await closed.promise;

  expect([answer, ctx.impd.imps.tracker.count(imp.id)]).toStrictEqual(['hello', 0]);
});

test('it ends the requests of visitors who came in with a credential that was replaced', async () => {
  const ctx = await setupTest();
  const imp = await ctx.createServedImp('web', ctx.echo.port);
  const first = await ctx.client.imps.expose({ name: 'web', auth: 'token' });

  invariant(first.credential !== null);

  const socket = new WebSocket(`wss://127.0.0.1:${String(ctx.publicPorts.https)}/`, {
    headers: { host: 'web.imp.test', authorization: `Bearer ${first.credential}` },
    tls: { rejectUnauthorized: false },
  });

  ctx.stack.defer(() => {
    socket.close();
  });

  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();

  socket.addEventListener('open', () => {
    opened.resolve();
  });

  socket.addEventListener('close', () => {
    closed.resolve();
  });

  await opened.promise;

  await ctx.client.imps.expose({ name: 'web', auth: 'token' });

  await closed.promise;

  expect(ctx.impd.imps.tracker.count(imp.id)).toBe(0);
});

test('it leaves an imp asleep, and answers 404, when it was taken off during the wait', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'web' });

  await ctx.client.imps.expose({ name: 'web', auth: 'none' });
  await ctx.client.imps.sleep({ name: 'web' });

  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const holding = ctx.impd.imps.withImp({ kind: 'name', name: 'web' }, async () => {
    held.resolve();

    await release.promise;
  });

  await held.promise;

  const visiting = ctx.visit('web.imp.test');

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(imp.id)).toBe(2);
  });

  await ctx.client.imps.unexpose({ name: 'web' });

  release.resolve();

  await holding;

  const response = await visiting;
  const page = await response.text();
  const after = await ctx.client.imps.get({ name: 'web' });

  expect([response.status, after.state]).toStrictEqual([404, 'sleeping']);
  expect(page).not.toInclude('web');
});

test('it leaves an imp asleep, and answers 404, when it got another address during the wait', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'web' });

  await ctx.client.imps.expose({ name: 'web', auth: 'none' });
  await ctx.client.imps.sleep({ name: 'web' });

  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const holding = ctx.impd.imps.withImp({ kind: 'name', name: 'web' }, async () => {
    held.resolve();

    await release.promise;
  });

  await held.promise;

  const visiting = ctx.visit('web.imp.test');

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(imp.id)).toBe(2);
  });

  // as an update of the project writes it, which would wait for the turn that the test holds
  await runSql(ctx.db, `UPDATE imps SET project = 'shop' WHERE id = ?`, [imp.id]);

  release.resolve();

  await holding;

  const response = await visiting;
  const after = await ctx.client.imps.get({ name: 'shop/web' });

  expect([response.status, after.state]).toStrictEqual([404, 'sleeping']);
});

test('it keeps an imp public across the migration, and makes no private one public', async () => {
  const released = createUnmigratedDatabase();

  await runReleasedMigrations(released);

  await runSql(
    released,
    `INSERT INTO imps (id, name, slot, exposure, public_auth, public_hash, state, ip, vcpus,
       memory_mib, created_at, last_active_at)
     VALUES ('i1', 'web', 1, 'public', 'token', ?, 'stopped', '10.66.0.6', 1, 512, 1, 1),
       ('i2', 'dev', 2, 'tailnet', NULL, NULL, 'stopped', '10.66.0.10', 1, 512, 1, 1)`,
    [buildCredentialHash('secret')],
  );

  const bytes = released.sqlite.serialize();

  const ctx = await setupTest({
    openDatabase: (now) => openHostDatabase(Database.deserialize(bytes), now),
  });

  const [none, wrong, dev] = await Promise.all([
    ctx.visit('web.imp.test'),
    ctx.visit('web.imp.test', { headers: { authorization: 'Bearer wrong' } }),
    ctx.visit('dev.imp.test', { headers: { authorization: 'Bearer secret' } }),
  ]);

  const right = await ctx.visit('web.imp.test', { headers: { authorization: 'Bearer secret' } });
  const imps = await ctx.client.imps.list({});

  await waitFor(() => {
    expect(ctx.readRecordNames()).toStrictEqual([['web.imp.test', '203.0.113.7']]);
  });

  expect([none.status, wrong.status, dev.status]).toStrictEqual([401, 401, 404]);

  // a visitor that signed in reaches the imp, which is stopped and wakes for nobody
  expect([401, 404]).not.toContain(right.status);

  expect(imps.map((imp) => [imp.name, imp.public])).toIncludeSameMembers([
    ['web', { auth: 'token' }],
    ['dev', undefined],
  ]);
});

test('it takes the record of a removed imp away', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'web' });

  await ctx.client.imps.expose({ name: 'web', auth: 'none' });

  const before = ctx.readRecordNames();

  await ctx.client.imps.remove({ name: 'web' });

  await waitFor(() => {
    expect(ctx.readRecordNames()).toStrictEqual([]);
  });

  expect(before).toStrictEqual([['web.imp.test', '203.0.113.7']]);
});

test('it moves the record of a public imp whose project changed to its new host label', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });

  await ctx.client.imps.expose({ name: 'shop/pr-142', auth: 'none' });

  const release = Promise.withResolvers<void>();

  // Cloudflare answers only once the update has
  network.use(
    http.get('https://api.cloudflare.com/client/v4/zones/:zoneId/dns_records', async () => {
      await release.promise;
    }),
  );

  const updated = await ctx.client.imps.update({ name: 'shop/pr-142', project: null });

  release.resolve();

  await waitFor(() => {
    expect(ctx.readRecordNames()).toStrictEqual([['pr-142.imp.test', '203.0.113.7']]);
  });

  const imp = await ctx.client.imps.get({ name: 'pr-142' });

  expect(updated.public?.warning).toBe(
    'the DNS record for pr-142.imp.test is not written yet: impd is writing it now',
  );

  expect(imp.public).toStrictEqual({ auth: 'none' });
});

test('it asks the DNS provider for nothing when a change leaves the public host labels as they were', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'web' });
  await createReadyImp(ctx.client, { name: 'dev', project: 'shop' });

  await ctx.client.imps.expose({ name: 'web', auth: 'none' });

  const asked = ctx.api.requests.length;

  await ctx.client.imps.update({ name: 'web', httpPort: 3000 });
  await ctx.client.imps.update({ name: 'shop/dev', project: null });
  await ctx.client.imps.remove({ name: 'dev' });

  expect(ctx.api.requests).toHaveLength(asked);
});

test('it exposes the imp and says why its record is not written yet', async () => {
  const ctx = await setupTest();

  network.use(
    http.get('https://api.cloudflare.com/client/v4/zones/:zoneId/dns_records', () =>
      HttpResponse.json(
        {
          success: false,
          errors: [{ code: 1000, message: 'DNS API down' }],
          messages: [],
          result: null,
        },
        { status: 500 },
      ),
    ),
  );

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });

  const exposed = await ctx.client.imps.expose({ name: 'shop/pr-142', auth: 'none' });
  const imp = await ctx.client.imps.get({ name: 'shop/pr-142' });
  const info = await ctx.client.system.info();

  const warning =
    'the DNS record for pr-142--shop.imp.test is not written yet (Cloudflare GET /zones/z1/dns_records: 500 DNS API down); impd tries again every 10 minutes';

  expect(exposed).toStrictEqual({
    url: 'https://pr-142--shop.imp.test',
    auth: 'none',
    user: null,
    credential: null,
    warning,
  });

  expect(imp.public).toStrictEqual({ auth: 'none', warning });

  expect(info.public).toStrictEqual({
    ip: '203.0.113.7',
    imps: 1,
    records: {
      live: 0,
      error: 'Cloudflare GET /zones/z1/dns_records: 500 DNS API down',
      nextAt: expect.toBeValidDate(),
    },
  });
});

test('it tries the records again every 10 minutes', async () => {
  const ctx = await setupTest();

  await ctx.createServedImp('web', ctx.echo.port);
  await ctx.client.imps.expose({ name: 'web', auth: 'none' });

  ctx.api.records.clear();

  await ctx.tickers.fire('public-exposure.records');

  expect(ctx.tickers.readDelays()).toContainEntry(['public-exposure.records', 600_000]);
  expect(ctx.readRecordNames()).toStrictEqual([['web.imp.test', '203.0.113.7']]);
});

test.each([
  [{ IMP_PUBLIC_IP: '' }, 'public imps need IMP_PUBLIC_IP on the host'],
  [
    { IMP_DOMAIN: '', IMP_DNS_PROVIDER: '', IMP_DNS_API_TOKEN: '', IMP_PUBLIC_IP: '' },
    'public imps need IMP_DOMAIN and IMP_PUBLIC_IP on the host',
  ],
])('it refuses an expose on a host with %p, and still takes an imp off', async (env, message) => {
  const ctx = await setupTest({ env });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'web' });

  // left from when the host had the settings
  await seedImpExposure(ctx.db, imp.id, { auth: 'none', user: null, hash: null });

  await expect(ctx.client.imps.expose({ name: 'web', auth: 'none' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message,
  });

  const unexposed = await ctx.client.imps.unexpose({ name: 'web' });
  const left = await ctx.store.readExposure(toTagged<ImpID>(imp.id));
  const info = await ctx.client.system.info();

  expect([unexposed.name, unexposed.public, left, info.public]).toStrictEqual([
    'web',
    undefined,
    null,
    null,
  ]);
});

test('it refuses to expose or unexpose an imp that is moving', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'web' });

  await updateImpMove(ctx.db, imp.id, 'sending');

  const outcomes = await Promise.allSettled([
    ctx.client.imps.expose({ name: 'web', auth: 'none' }),
    ctx.client.imps.unexpose({ name: 'web' }),
  ]);

  expect(outcomes).toMatchObject([
    { status: 'rejected', reason: { code: 'MOVING' } },
    { status: 'rejected', reason: { code: 'MOVING' } },
  ]);
});

test('it refuses to expose an imp that a move claims after the call read it', async () => {
  const gate = buildQueryGate('imps');

  const ctx = await setupTest({ wrapDatabase: gate.wrap });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'web' });

  gate.arm();

  const outcome = Promise.allSettled([ctx.client.imps.expose({ name: 'web', auth: 'none' })]);

  await gate.reached;
  await updateImpMove(ctx.db, imp.id, 'sending');

  gate.release();

  const [settled] = await outcome;
  const exposure = await ctx.store.readExposure(toTagged<ImpID>(imp.id));

  expect(settled).toMatchObject({ status: 'rejected', reason: { code: 'MOVING' } });
  expect(exposure).toBeNull();
});

test('it keeps an imp from moving that was made public while the move checked the other host', async () => {
  const source: { db: LoggedDatabase | null; id: string } = { db: null, id: '' };

  const hosts = await setupMoveHosts({
    hook: async (request, forward) => {
      if (request.url.endsWith('/move/check') && source.db !== null) {
        await seedImpExposure(source.db, source.id, { auth: 'none', user: null, hash: null });
      }

      return forward(request);
    },
  });

  await createUbuntuImage(hosts.source);

  const imp = await createReadyImp(hosts.source.client, { name: 'web', image: 'ubuntu' });

  Object.assign(source, { db: hosts.source.db, id: imp.id });

  await expect(hosts.runMove('web', true)).rejects.toThrow('unexpose');

  const left = await hosts.source.client.imps.get({ name: 'web' });

  expect(left.state).toBe('running');
});

test('it checks the caller again before it exposes the imp', async () => {
  const gate = buildQueryGate('imps');

  const ctx = await setupTest({ wrapDatabase: gate.wrap });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'web' });
  const token = await ctx.client.tokens.create({ name: 'worker', scope: 'manage' });

  const worker = ctx.buildClient(token.secret);

  gate.arm();

  const outcome = Promise.allSettled([worker.imps.expose({ name: 'web', auth: 'none' })]);

  await gate.reached;

  await runSql(ctx.db, "UPDATE tokens SET grants = ? WHERE name = 'worker'", [
    JSON.stringify([{ on: { projects: ['elsewhere'] }, scope: 'manage' }]),
  ]);

  gate.release();

  const [settled] = await outcome;
  const exposure = await ctx.store.readExposure(toTagged<ImpID>(imp.id));

  expect(settled).toMatchObject({ status: 'rejected', reason: { code: 'NOT_FOUND' } });
  expect(exposure).toBeNull();
});

test('it checks the caller again before it takes the imp off', async () => {
  const gate = buildQueryGate('imps');

  const ctx = await setupTest({ wrapDatabase: gate.wrap });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'web' });

  await ctx.client.imps.expose({ name: 'web', auth: 'none' });

  const token = await ctx.client.tokens.create({ name: 'worker', scope: 'manage' });

  const worker = ctx.buildClient(token.secret);

  gate.arm();

  const outcome = Promise.allSettled([worker.imps.unexpose({ name: 'web' })]);

  await gate.reached;

  await ctx.client.tokens.remove({ name: 'worker' });

  gate.release();

  const [settled] = await outcome;
  const exposure = await ctx.store.readExposure(toTagged<ImpID>(imp.id));

  expect(settled).toMatchObject({ status: 'rejected', reason: { code: 'UNAUTHORIZED' } });
  expect(exposure).toStrictEqual({ auth: 'none', user: null, hash: null });
});
