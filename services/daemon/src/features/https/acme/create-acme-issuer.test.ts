import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { network } from '@impz/shared/test-utils/network';
import { createFakeClock } from '@zgeoff/testing/clock';
import { HttpResponse, http } from 'msw';
import { buildStubFetch } from '../../../test-utils/network/build-stub-fetch';
import { createStubCloudflareApi } from '../../../test-utils/network/create-stub-cloudflare-api';
import { startStubAcmeServer } from '../../../test-utils/network/start-stub-acme-server';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { createChalltestsrvProvider } from '../dns/create-challtestsrv-provider';
import { createCloudflareProvider } from '../dns/create-cloudflare-provider';
import { createCertStore } from './cert-store';
import { createAcmeIssuer } from './create-acme-issuer';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'imp-acme-issuer-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  return { stack, directoryPath: directory };
}

test('it rejects an order whose authorization offers no dns-01 challenge', async () => {
  const ctx = await setupTest();

  const acmeServer = startStubAcmeServer(ctx.stack, {
    challengeTypes: ['http-01', 'tls-alpn-01'],
  });

  const issue = createAcmeIssuer({
    fetch,
    directoryUrl: acmeServer.directoryUrl,
    email: null,
    caPem: null,
    store: createCertStore(ctx.directoryPath),

    dns: createChalltestsrvProvider('http://127.0.0.1:9', fetch),
  });

  const issued = issue('imp.test');

  await expect(issued).rejects.toThrow(new Error('the CA offers no dns-01 challenge for imp.test'));

  expect(acmeServer.unexpected).toStrictEqual([]);
});

test('it logs a TXT record it could not remove after an order fails', async () => {
  const ctx = await setupTest();

  const acmeServer = startStubAcmeServer(ctx.stack, { challengeTypes: ['dns-01'] });

  network.use(
    http.post('http://challtestsrv.test/set-txt', () => new HttpResponse(null, { status: 200 }), {
      once: true,
    }),
    http.post('http://challtestsrv.test/set-txt', () => new HttpResponse(null, { status: 503 })),
    http.post('http://challtestsrv.test/clear-txt', () => new HttpResponse(null, { status: 503 })),
  );

  const issue = createAcmeIssuer({
    fetch,
    directoryUrl: acmeServer.directoryUrl,
    email: null,
    caPem: null,
    store: createCertStore(ctx.directoryPath),
    dns: createChalltestsrvProvider('http://challtestsrv.test', fetch),
  });

  const logs = captureImpdLogs();

  await expect(issue('imp.test')).toReject();

  expect(logs).toStrictEqual([
    'WARNING impd.https could not remove the TXT record _acme-challenge.imp.test: challtestsrv /clear-txt: 503',
  ]);
});

test('it removes the TXT values of an order that was cut before DNS returned their IDs', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['synthetic-token'] });
  const fqdn = '_acme-challenge.imp.test';

  network.use(
    ...api.handlers,
    http.get('https://acme.test/directory', () => new HttpResponse(null, { status: 503 })),
  );

  await api.zones.create({ id: 'test-zone', name: 'imp.test' });

  const dns = createCloudflareProvider({
    fetch,
    readToken: () => Promise.resolve('synthetic-token'),
    clock: createFakeClock(),
  });

  const oldStore = createCertStore(ctx.directoryPath);

  oldStore.writePendingTxt([
    { fqdn, value: 'cut-order' },
    { fqdn, value: 'never-written' },
  ]);

  await dns.addTxt(fqdn, 'cut-order');
  await dns.addTxt(fqdn, 'unrelated');

  const store = createCertStore(ctx.directoryPath);

  const issue = createAcmeIssuer({
    fetch,
    directoryUrl: 'https://acme.test/directory',
    email: null,
    caPem: null,
    store,
    dns,
  });

  await expect(issue('imp.test')).rejects.toThrow('HTTP 503');

  expect({
    pending: store.readPendingTxt(),
    values: api.readRecords().map((record) => record.content),
  }).toStrictEqual({ pending: [], values: ['unrelated'] });
});

test('it retains both planned TXT values when killed during the first DNS write', async () => {
  const ctx = await setupTest();

  const acmeServer = startStubAcmeServer(ctx.stack, { challengeTypes: ['dns-01'] });

  const child = Bun.spawn([
    process.execPath,
    '--eval',
    `
      const [directoryUrl, dataDir, issuerPath, storePath, dnsPath] = process.argv.slice(1);
      const { createAcmeIssuer } = await import(issuerPath);
      const { createCertStore } = await import(storePath);
      const { createChalltestsrvProvider } = await import(dnsPath);
      const dns = {
        ...createChalltestsrvProvider('http://127.0.0.1:1', fetch),
        addTxt: () => {
          process.kill(process.pid, 'SIGKILL');
          throw new Error('The DNS write must not return to the order.');
        },
      };
      const issue = createAcmeIssuer({
        directoryUrl, email: null, caPem: null, store: createCertStore(dataDir), dns, fetch,
      });
      await issue('imp.test');
    `,
    '--',
    acmeServer.directoryUrl,
    ctx.directoryPath,
    join(import.meta.dir, 'create-acme-issuer.ts'),
    join(import.meta.dir, 'cert-store.ts'),
    join(import.meta.dir, '../dns/create-challtestsrv-provider.ts'),
  ]);

  ctx.stack.defer(async () => {
    child.kill('SIGKILL');

    await child.exited;
  });

  await child.exited;

  const pending = createCertStore(ctx.directoryPath).readPendingTxt();

  expect({ signal: child.signalCode, pending }).toStrictEqual({
    signal: 'SIGKILL',
    pending: [
      { fqdn: '_acme-challenge.imp.test', value: expect.toBeString() },
      { fqdn: '_acme-challenge.imp.test', value: expect.toBeString() },
    ],
  });
});

test('it fails an order when the ACME server takes a request and never answers it', async () => {
  const ctx = await setupTest();

  const acmeServer = startStubAcmeServer(ctx.stack, {
    challengeTypes: ['dns-01'],
    unanswered: 'POST /new-order',
  });

  const issue = createAcmeIssuer({
    fetch,
    directoryUrl: acmeServer.directoryUrl,
    email: null,
    caPem: null,
    store: createCertStore(ctx.directoryPath),
    dns: createChalltestsrvProvider('http://127.0.0.1:9', fetch),
    requestTimeoutMs: 200,
  });

  const issued = issue('imp.test');

  await expect(issued).rejects.toThrowWithMessage(
    Error,
    'the ACME server did not answer (a connection or TLS failure)',
  );

  expect(acmeServer.held).toStrictEqual(['POST /new-order']);
});

test('it asks the ACME directory through the fetch it is given', async () => {
  const ctx = await setupTest();

  const send = buildStubFetch(() => new Response(null, { status: 503 }));

  const issue = createAcmeIssuer({
    fetch: send,
    directoryUrl: 'https://acme.test/directory',
    email: null,
    caPem: null,
    store: createCertStore(ctx.directoryPath),
    dns: createChalltestsrvProvider('http://challtestsrv.test', send),
  });

  const issued = issue('imp.test');

  await expect(issued).rejects.toThrowWithMessage(
    Error,
    'cannot reach the ACME server at https://acme.test/directory: HTTP 503',
  );

  expect(send).toHaveBeenCalledExactlyOnceWith(
    'https://acme.test/directory',
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});
