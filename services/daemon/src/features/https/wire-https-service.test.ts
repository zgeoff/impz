import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { claimFreePorts } from '@zgeoff/testing/process';
import { HttpResponse, http } from 'msw';
import { buildHttpsTools } from '../../impd/build-https-tools';
import { buildStubProxyListen } from '../../test-utils/features/build-stub-proxy-listen';
import { createMockCertificate } from '../../test-utils/features/create-mock-certificate';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { seedServicePort } from '../../test-utils/platform/seed-service-port';
import { createCertStore } from './acme/cert-store';
import { wireHttpsService } from './wire-https-service';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'imp-wire-https-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const deps = {
    ...buildHttpsTools(),
    dataDir: directory,
    reservedLabel: null,
    imps: { listImps: () => Promise.resolve([]) },
    clock: createFakeClock(),
    fetch,
    proxy: {
      listen: () => {
        throw new Error('no certificate arrives, so no listener starts');
      },
      findLabel: () => Promise.resolve(null),
      buildErrorPage: (status: number, detail: string) => new Response(detail, { status }),
    },
    readTailnet: null,
    readServePorts: () => Promise.resolve([]),
  };

  return { directoryPath: directory, deps };
}

test('it says at start that DNS records and certificates wait for a DNS token file it cannot read', async () => {
  const ctx = await setupTest();

  const tokenPath = join(ctx.directoryPath, 'dns-api-token');

  const service = wireHttpsService({
    ...ctx.deps,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'file', path: tokenPath }, apiUrl: null },
      acmeDirectory: 'http://127.0.0.1:1/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
  });

  onTestFinished(() => service.stop());

  const logs = captureImpdLogs();

  service.start();

  await waitFor(() => {
    expect(logs).toContain(
      `WARNING impd.https cannot read the DNS API token from ${tokenPath}: ENOENT; DNS records and certificates wait until it holds a token`,
    );
  });
});

test('it shows a failed renewal and its next try in host info', async () => {
  const ctx = await setupTest();

  const clock = createFakeClock({ startMs: Date.parse('2030-03-01T00:00:00Z') });

  const service = wireHttpsService({
    ...ctx.deps,
    clock,
    proxy: buildStubProxyListen(),
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'challtestsrv', token: null, apiUrl: 'http://127.0.0.1:1' },
      acmeDirectory: 'http://127.0.0.1:1/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
  });

  onTestFinished(() => service.stop());

  const stored = await createMockCertificate({
    names: ['imp.test', '*.imp.test'],
    notBefore: new Date('2030-01-01T00:00:00Z'),
    notAfter: new Date('2030-03-20T00:00:00Z'),
  });

  createCertStore(ctx.directoryPath, ctx.deps).writeCertificate(stored);

  service.start();

  await waitFor(async () => {
    const info = await service.readHostInfo();

    expect(info).toStrictEqual({
      domain: 'imp.test',
      apiHost: 'imp.test',
      certificate: {
        expiresAt: new Date('2030-03-20T00:00:00Z'),
        lastError: expect.toStartWith('cannot reach the ACME server at http://127.0.0.1:1/'),
        nextTryAt: new Date('2030-03-01T00:15:00Z'),
      },
      records: null,
      notListening: [],
      dnsToken: null,
    });
  });
});

test('it gives an imp no HTTPS address before the first certificate arrives', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  network.use(
    http.get('https://acme-v02.api.letsencrypt.org/directory', () => HttpResponse.error()),
    http.get('https://api.cloudflare.com/client/v4/zones', () => HttpResponse.error()),
  );

  const ctx = await startTestImpd(stack, {
    env: {
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
    },
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const urls = await ctx.client.imps.url({ name: 'box' });

  expect(urls).toStrictEqual({
    addresses: [{ kind: 'local', url: 'http://box.imp.localhost:7080', service: null }],
  });
});

test('it lists the addresses that each part gives', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  network.use(
    http.get('https://acme-v02.api.letsencrypt.org/directory', () => HttpResponse.error()),
    http.get('https://api.cloudflare.com/client/v4/zones', () => HttpResponse.error()),
  );

  const ports = claimFreePorts(2);
  const httpsPort = String(ports.take());

  const ctx = await startTestImpd(stack, {
    env: {
      IMP_HTTPS_PORT: httpsPort,
      IMP_HTTP_PORT: String(ports.take()),
      IMP_DOMAIN: 'imp.example.com',
      IMP_API_HOST: 'dash.imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
      IMP_TAILSCALE_NODE: '1',
    },
    boundaries: {
      proxyPorts: { proxy: 0, slot: (slot) => 7100 + slot },
      readTailscale: () =>
        Promise.resolve({
          state: 'Running',
          hostname: 'imp-host',
          dnsName: 'imp-host.tail1234.ts.net',
          ip: null,
          ips: [],
        }),
    },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'box', project: 'shop' });

  await seedServicePort(ctx.db, imp.id, { service: 'api', port: 3000 });

  await ctx.client.imps.expose({ name: imp.id, auth: 'token' });

  const stored = await createMockCertificate({
    names: ['dash.imp.example.com', '*.imp.example.com'],
  });

  createCertStore(ctx.dataDir, buildHttpsTools()).writeCertificate(stored);

  // impd reads the stored certificate when it starts
  await ctx.restartImpd();

  await waitFor(async () => {
    const urls = await ctx.client.imps.url({ name: imp.id });

    expect(urls.addresses).toIncludeSameMembers([
      { kind: 'local', url: 'http://box--shop.imp.localhost:7080', service: null },
      { kind: 'local', url: 'http://api--box--shop.imp.localhost:7080', service: 'api' },
      { kind: 'tailnet', url: 'http://imp-host:7100', service: null },
      { kind: 'https', url: `https://box--shop.imp.example.com:${httpsPort}`, service: null },
      { kind: 'https', url: `https://api--box--shop.imp.example.com:${httpsPort}`, service: 'api' },
      { kind: 'public', url: 'https://box--shop.imp.example.com', service: null },
    ]);
  });
});
