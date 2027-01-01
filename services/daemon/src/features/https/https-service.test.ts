import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { buildStubAnswerQueue } from '@impz/shared/test-utils/build-stub-answer-queue';
import { network } from '@impz/shared/test-utils/network';
import { buildStubTickerTimer } from '@impz/testing/stand-in/platform/build-stub-ticker-timer';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { claimFreePorts } from '@zgeoff/testing/process';
import { HttpResponse, http } from 'msw';
import invariant from 'tiny-invariant';
import { buildHttpsTools } from '../../impd/build-https-tools';
import { buildStubProxyListen } from '../../test-utils/features/build-stub-proxy-listen';
import { createMockCertificate } from '../../test-utils/features/create-mock-certificate';
import { createStubCloudflareApi } from '../../test-utils/features/create-stub-cloudflare-api';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import type { Certificate } from './acme/cert-store';
import { createCertStore } from './acme/cert-store';
import { createCloudflareProvider } from './dns/create-cloudflare-provider';
import { createDnsToken } from './dns/dns-token';
import { createHttpsService } from './https-service';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'imp-https-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const timer = buildStubTickerTimer();
  const tools = buildHttpsTools(timer.timer);

  return {
    stack,
    directoryPath: directory,
    store: createCertStore(directory, tools),
    logs: captureImpdLogs(),
    timer,
    tools,
    proxy: buildStubProxyListen(),
  };
}

test('it serves only the tailnet redirect until the first certificate arrives', async () => {
  const ctx = await setupTest();

  const issued = Promise.withResolvers<Certificate>();
  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: async (_domain, persist) => {
      const certificate = await issued.promise;

      persist(certificate);

      return certificate;
    },
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: null,
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  ctx.stack.defer(() => service.stop());

  ctx.stack.defer(async () => {
    const arrived = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

    issued.resolve(arrived);

    await waitFor(() => {
      invariant(ctx.store.readCertificate());
    });
  });

  service.start();

  await waitFor(() => {
    expect(service.readPorts()).toStrictEqual({ https: null, http: expect.toBeNumber() });
  });
});

test('it serves the certificate on loopback once it arrives', async () => {
  const ctx = await setupTest();

  const issued = Promise.withResolvers<Certificate>();
  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: async (_domain, persist) => {
      const certificate = await issued.promise;

      persist(certificate);

      return certificate;
    },
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: null,
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  const arrived = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  issued.resolve(arrived);

  const port = await waitFor(() => {
    const https = service.readPorts().https;

    expect(https).toBeNumber();

    return https;
  });

  const response = await fetch(`https://127.0.0.1:${String(port)}/`, {
    headers: { host: 'imp.test' },
    tls: { rejectUnauthorized: false },
  });

  const body = await response.text();

  expect(body).toBe('served on 127.0.0.1');
});

test('it gives a second set of listeners the new certificate', async () => {
  const ctx = await setupTest();

  const issued = Promise.withResolvers<Certificate>();

  const old = await createMockCertificate({
    names: ['imp.test', '*.imp.test'],
    notBefore: new Date('2030-01-01T00:00:00Z'),
    notAfter: new Date('2030-03-01T00:00:00Z'),
  });

  ctx.store.writeCertificate(old);

  const api = createStubCloudflareApi({ tokens: ['synthetic-token'] });

  network.use(...api.handlers);

  await api.zones.create({ id: 'test-zone', name: 'imp.test' });

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: {
        provider: 'cloudflare',
        token: { kind: 'value', value: 'synthetic-token' },
        apiUrl: null,
      },
      acmeDirectory: 'https://acme.test/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: async (_domain, persist) => {
      const certificate = await issued.promise;

      persist(certificate);

      return certificate;
    },
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('synthetic-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: null,
    readServePorts: () => Promise.resolve([]),
    now: () => Date.parse('2030-03-01T00:00:00Z'),
  });

  onTestFinished(() => service.stop());

  service.start();

  const second = service.openListeners({
    readAddresses: () => Promise.resolve(['127.0.0.1']),
    ports: { https: 0, http: 0 },
  });

  const port = await waitFor(() => {
    const https = second.readPorts().https;

    invariant(https !== null);

    return https;
  });

  const renewed = await createMockCertificate({
    names: ['renewed.test', 'imp.test', '*.imp.test'],
    notBefore: new Date('2030-03-01T00:00:00Z'),
    notAfter: new Date('2030-06-01T00:00:00Z'),
  });

  issued.resolve(renewed);

  await waitFor(() => {
    expect(ctx.proxy.events.filter((event) => event === 'start 127.0.0.1')).toHaveLength(4);
  });

  const name = await new Promise<string>((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
      resolve(String(socket.getPeerCertificate().subject.CN));

      socket.end();
    });

    socket.on('error', reject);
  });

  expect(name).toBe('renewed.test');
});

test('it logs the certificate it got', async () => {
  const ctx = await setupTest();

  const certificate = await createMockCertificate({
    names: ['imp.test', '*.imp.test'],
    notBefore: new Date('2030-01-01T00:00:00Z'),
    notAfter: new Date('2030-03-01T00:00:00Z'),
  });

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: (_domain, persist) => {
      persist(certificate);

      return Promise.resolve(certificate);
    },
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: null,
    readServePorts: () => Promise.resolve([]),
    now: () => Date.parse('2030-01-02T00:00:00Z'),
  });

  onTestFinished(() => service.stop());

  service.start();

  await waitFor(() => {
    expect(ctx.logs).toContain(
      'INFO impd.https got a certificate for imp.test, expiring 2030-03-01T00:00:00.000Z, in 0ms',
    );
  });
});

test('it says the domain answers only inside the host container when there is no tailnet', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: () => Promise.reject(new Error('the CA is down')),
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: null,
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  expect(ctx.logs).toContain(
    'INFO impd.https no tailnet; https://<imp>.imp.test answers only inside the host container',
  );
});

test('it serves an expired certificate on disk at start while renewal fails', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  const expired = await createMockCertificate({
    names: ['imp.test', '*.imp.test'],
    notBefore: new Date(Date.now() - 100 * 86_400_000),
    notAfter: new Date(Date.now() - 86_400_000),
  });

  ctx.store.writeCertificate(expired);

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: () => Promise.reject(new Error('the CA is down')),
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: null,
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  await waitFor(() => {
    expect(ctx.logs).toSatisfyAny((line: string) => line.includes('the CA is down'));
  });

  const response = await fetch(`https://127.0.0.1:${String(service.readPorts().https)}/`, {
    headers: { host: 'imp.test' },
    tls: { rejectUnauthorized: false },
  });

  const body = await response.text();

  expect(body).toBe('served on 127.0.0.1');
});

test('it gives an imp no HTTPS address while another program holds the port', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  const squatter = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    routes: { '/*': () => new Response('') },
  });

  ctx.stack.defer(() => squatter.stop(true));

  const stored = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  ctx.store.writeCertificate(stored);

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: squatter.port ?? 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: () => Promise.reject(new Error('the CA is down')),
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: null,
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  ctx.stack.defer(() => service.stop());
  service.start();

  await waitFor(() => {
    expect(service.readStatus().notListening).toBeArrayOfSize(1);
  });

  const addresses = await service.listAddresses({ name: 'box', project: null, servicePorts: {} });

  expect(addresses).toStrictEqual([]);
});

test('it says it serves an expired certificate until a renewal succeeds', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  const expired = await createMockCertificate({
    names: ['imp.test', '*.imp.test'],
    notBefore: new Date('2030-01-01T00:00:00Z'),
    notAfter: new Date('2030-02-01T00:00:00Z'),
  });

  ctx.store.writeCertificate(expired);

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: () => Promise.reject(new Error('the CA is down')),
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: null,
    readServePorts: () => Promise.resolve([]),
    now: () => Date.parse('2030-03-01T00:00:00Z'),
  });

  onTestFinished(() => service.stop());

  service.start();

  expect(ctx.logs).toContain(
    'INFO impd.https the stored certificate expired 2030-02-01T00:00:00.000Z; serving it until a renewal succeeds',
  );
});

test('it logs Cloudflare’s refusal of a bad DNS token', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['the-right-token'] });

  network.use(...api.handlers);

  await api.zones.create({ id: 'z1', name: 'imp.test' });

  const dns = createCloudflareProvider({
    ...ctx.tools,
    fetch,
    readToken: () => Promise.resolve('cf-secret-token'),
    clock: createFakeClock(),
  });

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'x' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,

    issue: async (domain) => {
      await dns.addTxt(`_acme-challenge.${domain}`, 'value');

      throw new Error('the issuer went on past a refused DNS step');
    },
    dns,
    proxy: ctx.proxy,
    readTailnet: () => Promise.resolve({ address: '127.0.0.2' }),
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  await waitFor(() => {
    expect(ctx.logs).toSatisfyAny((line: string) => line.includes('cannot point'));
  });

  expect(ctx.logs.filter((line) => line.includes('cannot point'))).toStrictEqual([
    'WARNING impd.https cannot point imp.test at 127.0.0.2: Cloudflare GET /zones: 403 Invalid access token',
  ]);

  expect(service.readStatus().records).toStrictEqual({
    isOk: false,
    error: 'cannot point imp.test at 127.0.0.2: Cloudflare GET /zones: 403 Invalid access token',
  });
});

test('it keeps a bad DNS token out of the log', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['the-right-token'] });

  network.use(...api.handlers);

  await api.zones.create({ id: 'z1', name: 'imp.test' });

  const dns = createCloudflareProvider({
    ...ctx.tools,
    fetch,
    readToken: () => Promise.resolve('cf-secret-token'),
    clock: createFakeClock(),
  });

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'x' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,

    issue: async (domain) => {
      await dns.addTxt(`_acme-challenge.${domain}`, 'value');

      throw new Error('the issuer went on past a refused DNS step');
    },
    dns,
    proxy: ctx.proxy,
    readTailnet: () => Promise.resolve({ address: '127.0.0.2' }),
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  await waitFor(() => {
    expect(ctx.logs).toSatisfyAny((line: string) => line.includes('cannot point'));
    expect(ctx.logs).toSatisfyAny((line: string) => line.includes('no certificate for'));
  });

  expect(ctx.logs).toSatisfyAll((line: string) => !line.includes('cf-secret-token'));
});

test('it binds only the tailnet redirect without a DNS token file', async () => {
  const ctx = await setupTest();

  const tokenPath = join(ctx.directoryPath, 'dns-api-token');
  const api = createStubCloudflareApi({ tokens: ['cf-token'] });
  const free = claimFreePorts(2);
  const httpsPort = free.take();
  const httpPort = free.take();

  network.use(...api.handlers);

  const dnsToken = createDnsToken({ kind: 'file', path: tokenPath }, Date.now);

  const dns = createCloudflareProvider({
    ...ctx.tools,
    readToken: dnsToken.read,
    clock: createFakeClock(),
    fetch,
  });

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort,
      httpPort,
      dns: { provider: 'cloudflare', token: { kind: 'file', path: tokenPath }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,

    issue: async (domain) => {
      await dns.addTxt(`_acme-challenge.${domain}`, 'value');

      throw new Error('the issuer went on past a DNS step with no token');
    },
    dns,
    proxy: ctx.proxy,
    readTailnet: () => Promise.resolve({ address: '127.0.0.2' }),
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  await waitFor(() => {
    invariant(ctx.logs.some((line) => line.includes('no certificate for imp.test')));
    invariant(ctx.logs.some((line) => line.includes('cannot point')));
  });

  const knocks = await Promise.allSettled(
    (
      [
        ['127.0.0.1', httpsPort],
        ['127.0.0.2', httpsPort],
        ['127.0.0.1', httpPort],
        ['127.0.0.2', httpPort],
      ] as const
    ).map(async ([hostname, port]) => {
      const socket = await Bun.connect({ hostname, port, socket: { data: () => {} } });

      socket.end();
    }),
  );

  expect(service.readPorts()).toStrictEqual({ https: null, http: httpPort });

  const refused = { status: 'rejected', reason: { code: 'ECONNREFUSED' } };

  expect(knocks).toMatchObject([
    refused,
    refused,
    { status: 'fulfilled' },
    { status: 'fulfilled' },
  ]);
});

test('it sends Cloudflare no call without a DNS token file', async () => {
  const ctx = await setupTest();

  const tokenPath = join(ctx.directoryPath, 'dns-api-token');
  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  const dnsToken = createDnsToken({ kind: 'file', path: tokenPath }, Date.now);

  const dns = createCloudflareProvider({
    ...ctx.tools,
    readToken: dnsToken.read,
    clock: createFakeClock(),
    fetch,
  });

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'file', path: tokenPath }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,

    issue: async (domain) => {
      await dns.addTxt(`_acme-challenge.${domain}`, 'value');

      throw new Error('the issuer went on past a DNS step with no token');
    },
    dns,
    proxy: ctx.proxy,
    readTailnet: () => Promise.resolve({ address: '127.0.0.2' }),
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  await waitFor(() => {
    expect(ctx.logs).toSatisfyAny((line: string) => line.includes('no certificate for imp.test'));
    expect(ctx.logs).toSatisfyAny((line: string) => line.includes('cannot point'));
  });

  expect(api.requests).toStrictEqual([]);
});

test('it names the missing DNS token file in the log', async () => {
  const ctx = await setupTest();

  const tokenPath = join(ctx.directoryPath, 'dns-api-token');
  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  const dnsToken = createDnsToken({ kind: 'file', path: tokenPath }, Date.now);

  const dns = createCloudflareProvider({
    ...ctx.tools,
    readToken: dnsToken.read,
    clock: createFakeClock(),
    fetch,
  });

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'file', path: tokenPath }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: () => Promise.reject(new Error('the CA is down')),
    dns,
    proxy: ctx.proxy,
    readTailnet: () => Promise.resolve({ address: '127.0.0.2' }),
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  await waitFor(() => {
    expect(ctx.logs).toContain(
      `WARNING impd.https cannot point imp.test at 127.0.0.2: cannot read the DNS API token from ${tokenPath}: ENOENT`,
    );
  });
});

test('it logs a records failure that repeats once, until it changes', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });
  const failure: { message: string | null } = { message: 'DNS down' };

  network.use(
    http.get('https://api.cloudflare.com/client/v4/zones/:zoneId/dns_records', () =>
      failure.message === null
        ? undefined
        : HttpResponse.json(
            {
              success: false,
              errors: [{ code: 1000, message: failure.message }],
              messages: [],
              result: null,
            },
            { status: 500 },
          ),
    ),
    ...api.handlers,
  );

  await api.zones.create({ id: 'z1', name: 'imp.test' });

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: () => Promise.reject(new Error('the CA is down')),
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: () => Promise.resolve({ address: '127.0.0.2' }),
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  await waitFor(() => {
    expect(ctx.logs).toSatisfyAny((line: string) => line.includes('cannot point'));
  });

  await ctx.timer.fire('https addresses');

  failure.message = 'DNS still down';

  await ctx.timer.fire('https addresses');
  await ctx.timer.fire('https addresses');

  failure.message = null;

  await ctx.timer.fire('https addresses');

  expect(service.readStatus().records).toStrictEqual({ isOk: true, error: null });

  expect(ctx.logs.filter((line) => line.includes('point'))).toStrictEqual([
    'WARNING impd.https cannot point imp.test at 127.0.0.2: Cloudflare GET /zones/z1/dns_records: 500 DNS down',
    'WARNING impd.https cannot point imp.test at 127.0.0.2: Cloudflare GET /zones/z1/dns_records: 500 DNS still down',
    'INFO impd.https imp.test and *.imp.test point at 127.0.0.2',
  ]);
});

test('it points the domain and its wildcard at the tailnet IP', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  await api.zones.create({ id: 'z1', name: 'imp.test' });

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: () => Promise.reject(new Error('the CA is down')),
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: () => Promise.resolve({ address: '127.0.0.2' }),
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  await waitFor(() => {
    expect(ctx.logs).toContain('INFO impd.https imp.test and *.imp.test point at 127.0.0.2');
  });

  expect(
    api.readRecords().map((record) => [record.name, record.type, record.content, record.comment]),
  ).toIncludeSameMembers([
    ['imp.test', 'A', '127.0.0.2', 'managed by impd'],
    ['*.imp.test', 'A', '127.0.0.2', 'managed by impd'],
  ]);
});

test('it points the API host and the wildcard at the tailnet IP, and leaves the bare domain alone', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  await api.zones.create({ id: 'z1', name: 'imp.test' });

  await api.records.create({
    zone_id: 'z1',
    name: 'imp.test',
    type: 'CNAME',
    content: 'tunnel.invalid',
    comment: 'a tunnel',
  });

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'dash.imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: () => Promise.reject(new Error('the CA is down')),
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: () => Promise.resolve({ address: '127.0.0.2' }),
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  await waitFor(() => {
    expect(ctx.logs).toContain('INFO impd.https dash.imp.test and *.imp.test point at 127.0.0.2');
  });

  expect(
    api.readRecords().map((record) => [record.name, record.type, record.content, record.comment]),
  ).toIncludeSameMembers([
    ['imp.test', 'CNAME', 'tunnel.invalid', 'a tunnel'],
    ['dash.imp.test', 'A', '127.0.0.2', 'managed by impd'],
    ['*.imp.test', 'A', '127.0.0.2', 'managed by impd'],
  ]);
});

test('it serves the domain on the tailnet IP', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  await api.zones.create({ id: 'z1', name: 'imp.test' });

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  ctx.store.writeCertificate(certificate);

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: () => Promise.reject(new Error('the CA is down')),
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: () => Promise.resolve({ address: '127.0.0.2' }),
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  await waitFor(() => {
    expect(ctx.proxy.events).toContain('start 127.0.0.2');
  });

  const response = await fetch(`https://127.0.0.2:${String(service.readPorts().https)}/`, {
    headers: { host: 'imp.test' },
    tls: { rejectUnauthorized: false },
  });

  const body = await response.text();

  expect(body).toBe('served on 127.0.0.2');
});

test('it warns that tailscale serve holds the tailnet HTTPS port', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  await api.zones.create({ id: 'z1', name: 'imp.test' });

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 8443,
      httpPort: 8080,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: () => Promise.reject(new Error('the CA is down')),
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: () => Promise.resolve({ address: '127.0.0.2' }),
    readServePorts: () => Promise.resolve([8443]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  await waitFor(() => {
    expect(ctx.logs).toContain(
      'WARNING impd.https tailscale serve holds tailnet port 8443, so impd never sees that traffic; remove it with `tailscale serve --https=8443 off` or `tailscale serve reset`',
    );
  });
});

test.each([
  { title: 'gives no answer', lost: null, expected: ['start 127.0.0.2'] },
  {
    title: 'has no address',
    lost: { address: null },
    expected: ['start 127.0.0.2', 'stop 127.0.0.2', 'start 127.0.0.2'],
  },
])('it reconciles the listener and DNS while the tailnet $title', async (row) => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  const answers = buildStubAnswerQueue([
    { address: '127.0.0.2' },
    row.lost,
    row.lost,
    { address: '127.0.0.2' },
  ]);

  network.use(...api.handlers);

  await api.zones.create({ id: 'z1', name: 'imp.test' });

  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  ctx.store.writeCertificate(certificate);

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: () => Promise.reject(new Error('the CA is down')),
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: () => Promise.resolve(answers.next()),
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  await waitFor(() => {
    expect(ctx.logs).toContain('INFO impd.https imp.test and *.imp.test point at 127.0.0.2');
  });

  const requestsBeforeLoss = api.requests.length;

  await ctx.timer.fire('https addresses');
  await ctx.timer.fire('https addresses');

  const requestsDuringLoss = api.requests.slice(requestsBeforeLoss);

  await ctx.timer.fire('https addresses');

  expect(answers.left).toBe(0);

  expect({
    listeners: ctx.proxy.events.filter((event) => event.endsWith('127.0.0.2')),
    records: requestsDuringLoss,
  }).toStrictEqual({ listeners: [...row.expected], records: [] });
});

test('it logs an address pass that fails', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: () => Promise.reject(new Error('the CA is down')),
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: () => Promise.reject(new Error('tailscaled is not running')),
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  await waitFor(() => {
    expect(ctx.logs).toContain('WARNING impd.https addresses: tailscaled is not running');
  });
});

test('it runs renewal every 10 minutes, and the addresses every 30 seconds', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: () => Promise.reject(new Error('the CA is down')),
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: null,
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  expect(ctx.timer.readDelays()).toStrictEqual({
    'https renewal': 600_000,
    'https addresses': 30_000,
  });
});

test('it asks for a certificate again on each renewal tick', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });
  const asked: string[] = [];
  const clock = { now: Date.parse('2030-01-10T00:00:00Z') };

  network.use(...api.handlers);

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: (domain) => {
      asked.push(domain);

      return Promise.reject(new Error('the CA is down'));
    },
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: null,
    readServePorts: () => Promise.resolve([]),
    now: () => clock.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  await waitFor(() => {
    invariant(asked[0] !== undefined, 'no first renewal yet');
  });

  clock.now += 2 * 86_400_000;

  await ctx.timer.fire('https renewal');

  expect(asked).toStrictEqual(['imp.test', 'imp.test']);
});

test.each(['stopLoops', 'stop'] as const)('it cancels every pending tick on %s', async (method) => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: () => Promise.reject(new Error('the CA is down')),
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: null,
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  service.start();

  const delaysBefore = ctx.timer.readDelays();

  await service[method]();

  expect(delaysBefore).toContainAllKeys(['https renewal', 'https addresses']);
  expect(ctx.timer.readDelays()).toStrictEqual({});
});

test('it waits for the startup order on stop and starts no listener for its certificate', async () => {
  const ctx = await setupTest();

  const issued = Promise.withResolvers<Certificate>();
  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  const service = createHttpsService({
    ...ctx.tools,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'https://acme.invalid/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
    store: ctx.store,
    issue: async (_domain, persist) => {
      const certificate = await issued.promise;

      persist(certificate);

      return certificate;
    },
    dns: createCloudflareProvider({
      ...ctx.tools,
      fetch,
      readToken: () => Promise.resolve('cf-token'),
      clock: createFakeClock(),
    }),
    proxy: ctx.proxy,
    readTailnet: null,
    readServePorts: () => Promise.resolve([]),
    now: Date.now,
  });

  onTestFinished(() => service.stop());

  const arrived = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  service.start();

  const stopping = service.stop();

  const beforeIssue = await Promise.race([
    stopping.then(() => 'stopped'),
    new Promise<string>((resolve) => {
      setImmediate(resolve, 'waiting');
    }),
  ]);

  issued.resolve(arrived);

  await stopping;

  await waitFor(() => {
    expect(ctx.logs).toSatisfyAny((line: string) => line.includes('got a certificate'));
  });

  expect({ beforeIssue, listeners: ctx.proxy.events }).toStrictEqual({
    beforeIssue: 'waiting',
    listeners: [],
  });
});
