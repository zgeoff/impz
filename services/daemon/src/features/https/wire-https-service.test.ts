import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { HttpResponse, http } from 'msw';
import { buildHttpsTools } from '../../impd/build-https-tools';
import { buildStubProxyListen } from '../../test-utils/network/build-stub-proxy-listen';
import { createMockCertificate } from '../../test-utils/network/create-mock-certificate';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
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

test('it reports the HTTPS URL when impd has a domain', async () => {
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
    local: 'http://box.imp.localhost:7080',
    https: 'https://box.imp.example.com',
    public: null,
    service: null,
    tailnet: null,
    services: [],
  });
});
