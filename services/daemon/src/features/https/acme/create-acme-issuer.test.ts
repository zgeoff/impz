import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { network } from '@impz/shared/test-utils/network';
import { createFakeClock } from '@zgeoff/testing/clock';
import { HttpResponse, http } from 'msw';
import invariant from 'tiny-invariant';
import { buildHttpsTools } from '../../../impd/build-https-tools';
import { createMockCertificate } from '../../../test-utils/features/create-mock-certificate';
import { createStubCloudflareApi } from '../../../test-utils/features/create-stub-cloudflare-api';
import { startStubAcmeServer } from '../../../test-utils/features/start-stub-acme-server';
import { buildStubFetch } from '../../../test-utils/platform/build-stub-fetch';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { createChalltestsrvProvider } from '../dns/create-challtestsrv-provider';
import { createCloudflareProvider } from '../dns/create-cloudflare-provider';
import type { TxtReceipt } from '../dns/dns-provider';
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
    ...buildHttpsTools(),
    fetch,
    directoryUrl: acmeServer.directoryUrl,
    email: null,
    caPem: null,
    store: createCertStore(ctx.directoryPath, buildHttpsTools()),

    dns: createChalltestsrvProvider('http://127.0.0.1:9', fetch),
  });

  const issued = issue('imp.test');

  await expect(issued).rejects.toThrow(new Error('the CA offers no dns-01 challenge for imp.test'));

  expect(acmeServer.unexpected).toStrictEqual([]);
});

test('it logs a TXT record it could not remove after an order fails', async () => {
  const ctx = await setupTest();

  const acmeServer = startStubAcmeServer(ctx.stack, { challengeTypes: ['dns-01'] });
  const api = createStubCloudflareApi({ tokens: ['synthetic-token'] });

  network.use(
    http.post(
      'https://api.cloudflare.com/client/v4/zones/test-zone/dns_records',
      () => new HttpResponse(null, { status: 503 }),
    ),
    http.get(
      'https://api.cloudflare.com/client/v4/zones/test-zone/dns_records',
      () => new HttpResponse(null, { status: 503 }),
    ),
    ...api.handlers,
  );

  await api.zones.create({ id: 'test-zone', name: 'imp.test' });

  const issue = createAcmeIssuer({
    ...buildHttpsTools(),
    fetch,
    directoryUrl: acmeServer.directoryUrl,
    email: null,
    caPem: null,
    store: createCertStore(ctx.directoryPath, buildHttpsTools()),
    dns: createCloudflareProvider({
      ...buildHttpsTools(),
      fetch,
      readToken: () => Promise.resolve('synthetic-token'),
      clock: createFakeClock(),
    }),
  });

  const logs = captureImpdLogs();

  await expect(issue('imp.test')).toReject();

  expect(logs).toStrictEqual([
    'WARNING impd.https could not remove the TXT record _acme-challenge.imp.test: Cloudflare GET /zones/test-zone/dns_records: 503 no Cloudflare answer',
  ]);
});

test('it removes a later-page TXT value of an order that was cut before DNS returned its ID', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['synthetic-token'], maxPerPage: 1 });
  const fqdn = '_acme-challenge.imp.test';

  network.use(
    ...api.handlers,
    http.get('https://acme.test/directory', () => new HttpResponse(null, { status: 503 })),
  );

  await api.zones.create({ id: 'test-zone', name: 'imp.test' });

  const dns = createCloudflareProvider({
    ...buildHttpsTools(),
    fetch,
    readToken: () => Promise.resolve('synthetic-token'),
    clock: createFakeClock(),
  });

  const oldStore = createCertStore(ctx.directoryPath, buildHttpsTools());

  oldStore.writePendingTxt([
    { fqdn, value: 'cut-order' },
    { fqdn, value: 'never-written' },
  ]);

  await dns.addTxt(fqdn, 'unrelated');
  await dns.addTxt(fqdn, 'cut-order');

  const store = createCertStore(ctx.directoryPath, buildHttpsTools());

  const issue = createAcmeIssuer({
    ...buildHttpsTools(),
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

test('it reaches the CA for a new domain after the DNS token loses the old zone', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({
    tokens: ['new-token'],
    zonesOf: { 'new-token': ['new-zone'] },
  });

  network.use(
    ...api.handlers,
    http.get('https://acme.test/directory', () => new HttpResponse(null, { status: 503 })),
  );

  await api.zones.create({ id: 'old-zone', name: 'old.test' });
  await api.zones.create({ id: 'new-zone', name: 'new.test' });

  const store = createCertStore(ctx.directoryPath, buildHttpsTools());

  store.writePendingTxt([{ fqdn: '_acme-challenge.old.test', value: 'cut-order' }]);

  const issue = createAcmeIssuer({
    ...buildHttpsTools(),
    fetch,
    directoryUrl: 'https://acme.test/directory',
    email: null,
    caPem: null,
    store,
    dns: createCloudflareProvider({
      ...buildHttpsTools(),
      fetch,
      readToken: () => Promise.resolve('new-token'),
      clock: createFakeClock(),
    }),
  });

  await expect(issue('new.test')).rejects.toThrow('HTTP 503');

  expect(store.readPendingTxt()).toStrictEqual([
    { fqdn: '_acme-challenge.old.test', value: 'cut-order' },
  ]);
});

test('it reaches the CA when a different DNS account serves the same domain', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({
    tokens: ['old-token', 'new-token'],
    zonesOf: { 'old-token': ['old-zone'], 'new-token': ['new-zone'] },
  });

  const fqdn = '_acme-challenge.imp.test';
  const token = { value: 'old-token' };

  network.use(
    ...api.handlers,
    http.get('https://acme.test/directory', () => new HttpResponse(null, { status: 503 })),
  );

  await api.zones.create({ id: 'old-zone', name: 'imp.test' });
  await api.zones.create({ id: 'new-zone', name: 'imp.test' });

  const dns = createCloudflareProvider({
    ...buildHttpsTools(),
    fetch,
    readToken: () => Promise.resolve(token.value),
    clock: createFakeClock(),
  });

  const scope = await dns.readTxtScope?.(fqdn);

  invariant(scope !== undefined);

  const store = createCertStore(ctx.directoryPath, buildHttpsTools());

  const record = await dns.addTxt(fqdn, 'cut-order');

  store.writePendingTxt([{ ...record, scope }]);

  token.value = 'new-token';

  const issue = createAcmeIssuer({
    ...buildHttpsTools(),
    fetch,
    directoryUrl: 'https://acme.test/directory',
    email: null,
    caPem: null,
    store,
    dns,
  });

  await expect(issue('imp.test')).rejects.toThrow('HTTP 503');

  expect({
    receipts: store.readPendingTxt(),
    records: api.readRecords().map((entry) => [entry.zone_id, entry.content]),
  }).toStrictEqual({ receipts: [{ ...record, scope }], records: [['old-zone', 'cut-order']] });
});

test('it saves the issued certificate before cleanup and keeps it when clearing the journal fails', async () => {
  const ctx = await setupTest();
  const certificate = await createMockCertificate({ names: ['imp.test', '*.imp.test'] });

  const ca = startStubAcmeServer(ctx.stack, {
    challengeTypes: ['dns-01'],
    certificatePem: certificate.chainPem,
  });

  const store = createCertStore(ctx.directoryPath, buildHttpsTools());
  const chainAtCleanup: (string | undefined)[] = [];
  const idsAtCleanup: (string | undefined)[] = [];

  const dns = {
    ...createChalltestsrvProvider('http://127.0.0.1:9', fetch),
    readTxtScope: () => Promise.resolve('synthetic-zone'),
    addTxt: (fqdn: string, value: string) => Promise.resolve({ fqdn, value, id: 'test-id' }),
    removeTxt: (record: TxtReceipt) => {
      chainAtCleanup.push(store.readCertificate()?.chainPem);
      idsAtCleanup.push(record.id);

      return Promise.resolve();
    },
  };

  const issue = createAcmeIssuer({
    ...buildHttpsTools(),
    fetch,
    directoryUrl: ca.directoryUrl,
    email: null,
    caPem: null,
    store: {
      ...store,
      writePendingTxt: (records) => {
        if (records.length === 0) {
          throw new Error('synthetic journal write failure');
        }

        store.writePendingTxt(records);
      },
    },
    dns,
  });

  const issued = await issue('imp.test');

  expect({ issued: issued.chainPem.trimEnd(), chainAtCleanup, idsAtCleanup }).toStrictEqual({
    issued: certificate.chainPem.trimEnd(),
    chainAtCleanup: [certificate.chainPem.trimEnd(), certificate.chainPem.trimEnd()],
    idsAtCleanup: ['test-id', 'test-id'],
  });
});

test('it removes the TXT values of an order that was cut', async () => {
  const ctx = await setupTest();

  const acmeServer = startStubAcmeServer(ctx.stack, { challengeTypes: ['dns-01'] });
  const api = createStubCloudflareApi({ tokens: ['synthetic-token'] });

  network.use(
    ...api.handlers,
    http.get('https://acme.test/directory', () => new HttpResponse(null, { status: 503 })),
  );

  const zone = await api.zones.create({ id: 'test-zone', name: 'imp.test' });

  const dns = createCloudflareProvider({
    ...buildHttpsTools(),
    fetch,
    readToken: () => Promise.resolve('synthetic-token'),
    clock: createFakeClock(),
  });

  const scope = await dns.readTxtScope?.('_acme-challenge.imp.test');

  invariant(scope !== undefined, 'Cloudflare names the scope of a TXT value');

  const child = Bun.spawn(
    [
      process.execPath,
      '--eval',
      `
        const [directoryUrl, dataDir, scope, issuerPath, storePath, toolsPath] =
          process.argv.slice(1);
        const { buildHttpsTools } = await import(toolsPath);
        const tools = buildHttpsTools();
        const { createAcmeIssuer } = await import(issuerPath);
        const { createCertStore } = await import(storePath);
        const dns = {
          readTxtScope: () => Promise.resolve(scope),
          addTxt: async (_fqdn, value) => {
            await Bun.write(Bun.stdout, value);
            await new Promise(() => setInterval(() => {}, 1000));
          },
        };
        const issue = createAcmeIssuer({
          ...tools, store: createCertStore(dataDir, tools),
          directoryUrl, email: null, caPem: null, dns, fetch,
        });
        await issue('imp.test');
      `,
      '--',
      acmeServer.directoryUrl,
      ctx.directoryPath,
      scope,
      join(import.meta.dir, 'create-acme-issuer.ts'),
      join(import.meta.dir, 'cert-store.ts'),
      join(import.meta.dir, '../../../impd/build-https-tools.ts'),
    ],
    { stdout: 'pipe' },
  );

  ctx.stack.defer(async () => {
    child.kill('SIGKILL');

    await child.exited;
  });

  const sent = await child.stdout.getReader().read();

  // Cloudflare takes the value, and the order dies before it reads the answer
  await api.records.create({
    zone_id: zone.id,
    type: 'TXT',
    name: '_acme-challenge.imp.test',
    content: new TextDecoder().decode(sent.value),
  });

  await api.records.create({
    zone_id: zone.id,
    type: 'TXT',
    name: '_acme-challenge.imp.test',
    content: 'unrelated',
  });

  child.kill('SIGKILL');

  await child.exited;

  const store = createCertStore(ctx.directoryPath, buildHttpsTools());

  const issue = createAcmeIssuer({
    ...buildHttpsTools(),
    fetch,
    directoryUrl: 'https://acme.test/directory',
    email: null,
    caPem: null,
    store,
    dns,
  });

  await expect(issue('imp.test')).rejects.toThrow('HTTP 503');

  expect({
    signal: child.signalCode,
    pending: store.readPendingTxt(),
    values: api.readRecords().map((record) => record.content),
  }).toStrictEqual({ signal: 'SIGKILL', pending: [], values: ['unrelated'] });
});

test('it retains both planned TXT values when killed during the first DNS write', async () => {
  const ctx = await setupTest();

  const acmeServer = startStubAcmeServer(ctx.stack, { challengeTypes: ['dns-01'] });

  const child = Bun.spawn([
    process.execPath,
    '--eval',
    `
      const [directoryUrl, dataDir, issuerPath, storePath, dnsPath, toolsPath] =
        process.argv.slice(1);
      const { buildHttpsTools } = await import(toolsPath);
      const tools = buildHttpsTools();
      const { createAcmeIssuer } = await import(issuerPath);
      const { createCertStore } = await import(storePath);
      const { createChalltestsrvProvider } = await import(dnsPath);
      const dns = {
        ...createChalltestsrvProvider('http://127.0.0.1:1', fetch),
        readTxtScope: () => Promise.resolve('synthetic-zone'),
        addTxt: () => {
          process.kill(process.pid, 'SIGKILL');
          throw new Error('The DNS write must not return to the order.');
        },
      };
      const issue = createAcmeIssuer({
        ...tools, store: createCertStore(dataDir, tools),
        directoryUrl, email: null, caPem: null, dns, fetch,
      });
      await issue('imp.test');
    `,
    '--',
    acmeServer.directoryUrl,
    ctx.directoryPath,
    join(import.meta.dir, 'create-acme-issuer.ts'),
    join(import.meta.dir, 'cert-store.ts'),
    join(import.meta.dir, '../dns/create-challtestsrv-provider.ts'),
    join(import.meta.dir, '../../../impd/build-https-tools.ts'),
  ]);

  ctx.stack.defer(async () => {
    child.kill('SIGKILL');

    await child.exited;
  });

  await child.exited;

  const pending = createCertStore(ctx.directoryPath, buildHttpsTools()).readPendingTxt();

  expect({ signal: child.signalCode, pending }).toStrictEqual({
    signal: 'SIGKILL',
    pending: [
      { fqdn: '_acme-challenge.imp.test', value: expect.toBeString(), scope: 'synthetic-zone' },
      { fqdn: '_acme-challenge.imp.test', value: expect.toBeString(), scope: 'synthetic-zone' },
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
    ...buildHttpsTools(),
    fetch,
    directoryUrl: acmeServer.directoryUrl,
    email: null,
    caPem: null,
    store: createCertStore(ctx.directoryPath, buildHttpsTools()),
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
    ...buildHttpsTools(),
    fetch: send,
    directoryUrl: 'https://acme.test/directory',
    email: null,
    caPem: null,
    store: createCertStore(ctx.directoryPath, buildHttpsTools()),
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
