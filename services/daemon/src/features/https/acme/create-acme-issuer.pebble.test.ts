import { expect, onTestFinished, test } from 'bun:test';
import { X509Certificate, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { network } from '@impz/shared/test-utils/network';
import { systemClock } from '@zgeoff/std';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { buildHttpsTools } from '../../../impd/build-https-tools';
import { createStubCloudflareApi } from '../../../test-utils/features/create-stub-cloudflare-api';
import { startPebbleStack } from '../../../test-utils/features/start-pebble-stack';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { createChalltestsrvProvider } from '../dns/create-challtestsrv-provider';
import { createCloudflareProvider } from '../dns/create-cloudflare-provider';
import { createCertStore } from './cert-store';
import { createAcmeIssuer } from './create-acme-issuer';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const prefix = `imp-acme-it-${String(process.pid)}-${randomUUID().slice(0, 8)}`;

  const directory = await mkdtemp(join(tmpdir(), 'imp-acme-it-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const pebble = await startPebbleStack(stack, prefix, {
    minicaDir: directory,
    clock: systemClock,
  });

  return { pebble, directoryPath: directory };
}

test('it issues one certificate for the domain and its wildcard', async () => {
  const ctx = await setupTest();

  const issue = createAcmeIssuer({
    ...buildHttpsTools(),
    fetch,
    directoryUrl: ctx.pebble.directoryUrl,
    email: null,
    caPem: ctx.pebble.minicaPem,
    store: createCertStore(ctx.directoryPath, buildHttpsTools()),
    dns: createChalltestsrvProvider(ctx.pebble.challtestsrvUrl, fetch),

    // a challenge still pending at the first poll waits backoffMin before the
    // next one: acme-client's 5 s default would spend the test's whole budget
    poll: { backoffAttempts: 10, backoffMin: 50, backoffMax: 500 },
  });

  const issueStarted = performance.now();

  const certificate = await issue('imp.test');

  const issueMs = Math.round(performance.now() - issueStarted);

  console.error(`pebble: issue ${String(issueMs)} ms`);

  expect(new X509Certificate(certificate.chainPem).subjectAltName).toBe(
    'DNS:imp.test, DNS:*.imp.test',
  );

  expect(certificate.keyPem).toMatch(
    /^-----BEGIN PRIVATE KEY-----\n[\s\S]+\n-----END PRIVATE KEY-----\n?$/u,
  );
});

test('it renews with the account the stored key already has', async () => {
  const ctx = await setupTest();

  const issue = createAcmeIssuer({
    ...buildHttpsTools(),
    fetch,
    directoryUrl: ctx.pebble.directoryUrl,
    email: null,
    caPem: ctx.pebble.minicaPem,
    store: createCertStore(ctx.directoryPath, buildHttpsTools()),
    dns: createChalltestsrvProvider(ctx.pebble.challtestsrvUrl, fetch),

    // a challenge still pending at the first poll waits backoffMin before the
    // next one: acme-client's 5 s default would spend the test's whole budget
    poll: { backoffAttempts: 10, backoffMin: 50, backoffMax: 500 },
  });

  const store = createCertStore(ctx.directoryPath, buildHttpsTools());

  const first = await issue('imp.test');

  const account = store.readAccount(ctx.pebble.directoryUrl);

  invariant(account);

  const second = await issue('imp.test');

  expect(second.chainPem).not.toBe(first.chainPem);
  expect(store.readAccount(ctx.pebble.directoryUrl)).toStrictEqual(account);
});

test('it opens a new account and still issues when the account file is lost', async () => {
  const ctx = await setupTest();

  const first = createAcmeIssuer({
    ...buildHttpsTools(),
    fetch,
    directoryUrl: ctx.pebble.directoryUrl,
    email: null,
    caPem: ctx.pebble.minicaPem,
    store: createCertStore(ctx.directoryPath, buildHttpsTools()),
    dns: createChalltestsrvProvider(ctx.pebble.challtestsrvUrl, fetch),

    // a challenge still pending at the first poll waits backoffMin before the
    // next one: acme-client's 5 s default would spend the test's whole budget
    poll: { backoffAttempts: 10, backoffMin: 50, backoffMax: 500 },
  });

  const store = createCertStore(ctx.directoryPath, buildHttpsTools());

  await first('imp.test');

  const lost = store.readAccount(ctx.pebble.directoryUrl);

  invariant(lost);

  await rm(join(ctx.directoryPath, 'tls', 'account.json'));

  const second = createAcmeIssuer({
    ...buildHttpsTools(),
    fetch,
    directoryUrl: ctx.pebble.directoryUrl,
    email: null,
    caPem: ctx.pebble.minicaPem,
    store: createCertStore(ctx.directoryPath, buildHttpsTools()),
    dns: createChalltestsrvProvider(ctx.pebble.challtestsrvUrl, fetch),
  });

  const certificate = await second('imp.test');

  const opened = store.readAccount(ctx.pebble.directoryUrl);

  invariant(opened);

  expect(opened.url).not.toBe(lost.url);
  expect(opened.keyPem).not.toBe(lost.keyPem);

  expect(new X509Certificate(certificate.chainPem).subjectAltName).toBe(
    'DNS:imp.test, DNS:*.imp.test',
  );
});

test('it rejects an untrusted ACME server in words, not as an axios crash', async () => {
  const ctx = await setupTest();

  const issue = createAcmeIssuer({
    ...buildHttpsTools(),
    fetch,
    directoryUrl: ctx.pebble.directoryUrl,
    email: null,
    caPem: null,
    store: createCertStore(ctx.directoryPath, buildHttpsTools()),
    dns: createChalltestsrvProvider(ctx.pebble.challtestsrvUrl, fetch),
  });

  await expect(issue('imp.test')).rejects.toThrowWithMessage(
    Error,
    `cannot reach the ACME server at ${ctx.pebble.directoryUrl}: unable to verify the first certificate`,
  );
});

test('it rejects an ACME directory that answers with an error status', async () => {
  const ctx = await setupTest();

  const issue = createAcmeIssuer({
    ...buildHttpsTools(),
    fetch,
    directoryUrl: `${ctx.pebble.directoryUrl}-missing`,
    email: null,
    caPem: ctx.pebble.minicaPem,
    store: createCertStore(ctx.directoryPath, buildHttpsTools()),
    dns: createChalltestsrvProvider(ctx.pebble.challtestsrvUrl, fetch),
  });

  await expect(issue('imp.test')).rejects.toThrowWithMessage(
    Error,
    `cannot reach the ACME server at ${ctx.pebble.directoryUrl}-missing: HTTP 404`,
  );
});

test('it rejects with the DNS provider reason, and no token, when the provider refuses the token', async () => {
  const ctx = await setupTest();

  network.use(...createStubCloudflareApi({ tokens: [] }).handlers);

  const logs = captureImpdLogs();

  const issue = createAcmeIssuer({
    ...buildHttpsTools(),
    fetch,
    directoryUrl: ctx.pebble.directoryUrl,
    email: null,
    caPem: ctx.pebble.minicaPem,
    store: createCertStore(ctx.directoryPath, buildHttpsTools()),
    dns: createCloudflareProvider({
      ...buildHttpsTools(),
      fetch,
      readToken: () => Promise.resolve('integration-secret-token'),
      clock: createFakeClock(),
    }),
  });

  const issued = issue('imp.test');

  await expect(issued).rejects.toThrowWithMessage(
    Error,
    'Cloudflare GET /zones: 403 Invalid access token',
  );

  expect(logs).toStrictEqual([]);
});
