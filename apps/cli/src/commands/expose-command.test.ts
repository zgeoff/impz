import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubCloudflareApi } from '@impz/daemon/test-utils';
import { createMockCertificate } from '@impz/daemon/test-utils/network/create-mock-certificate';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import { HttpResponse, http } from 'msw';
import * as z from 'zod';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'imp-cli-expose-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const certificate = await createMockCertificate({
    names: ['imp.example.com', '*.imp.example.com'],
  });

  await Bun.write(
    join(dataDir, 'tls', 'certificate.pem'),
    `${certificate.keyPem.trimEnd()}\n${certificate.chainPem}`,
  );

  const cloudflare = createStubCloudflareApi({ tokens: ['unused'] });

  await cloudflare.zones.create({ name: 'imp.example.com' });

  network.use(...cloudflare.handlers);

  const ports = claimFreePorts(4);
  const publicPort = ports.take();

  const harness = await startTestImpd(stack, {
    dataDir,
    rootToken: 'root-token-for-expose',

    // an imp's awake time reads the same on every call
    frozenClockMs: Date.now(),
    env: {
      // the certificate order goes to a closed port
      IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
      IMP_HTTPS_PORT: String(ports.take()),
      IMP_HTTP_PORT: String(ports.take()),
      IMP_PUBLIC_HTTPS_PORT: String(publicPort),
      IMP_PUBLIC_HTTP_PORT: String(ports.take()),
    },
  });

  await harness.createTestImage('ubuntu');

  const send = async (name: string, headers: Readonly<Record<string, string>>) => {
    const response = await fetch(`https://127.0.0.1:${String(publicPort)}/`, {
      headers: { host: `${name}.imp.example.com`, ...headers },
      tls: { rejectUnauthorized: false },
    });

    return { status: response.status, body: await response.text() };
  };

  return {
    stack,
    harness,
    send,
    readRecords: cloudflare.readRecords,
    env: { IMP_URL: harness.url, IMP_TOKEN: 'root-token-for-expose' },
  };
}

test('it prints the URL, the auth and the credential of an exposed imp as JSON, with a token by default', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.harness.client, { name: 'dev' });

  const exposed = await runCLIInProcess({
    args: ['expose', 'dev'],
    env: ctx.env,
  });

  const answer: unknown = JSON.parse(exposed.stdout);

  expect({ ...exposed, stdout: answer }).toStrictEqual({
    stdout: {
      url: 'https://dev.imp.example.com',
      auth: 'token',
      user: null,
      credential: expect.any(String),
    },
    stderr: '',
    code: 0,
  });
});

test('it publishes a DNS record that points an exposed imp at the public address', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.harness.client, { name: 'dev' });
  await runCLIInProcess({ args: ['expose', 'dev', '--auth', 'token'], env: ctx.env });

  expect(
    ctx.readRecords().map((record) => [record.type, record.name, record.content]),
  ).toStrictEqual([['A', 'dev.imp.example.com', '203.0.113.7']]);
});

test('it removes the DNS record of an imp that unexpose took off the internet', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.harness.client, { name: 'dev' });
  await runCLIInProcess({ args: ['expose', 'dev', '--auth', 'token'], env: ctx.env });

  const published = ctx.readRecords().map((record) => record.name);

  const unexposed = await runCLIInProcess({ args: ['unexpose', 'dev'], env: ctx.env });

  expect(unexposed.code).toBe(0);

  expect({ published, left: ctx.readRecords() }).toStrictEqual({
    published: ['dev.imp.example.com'],
    left: [],
  });
});

test('it refuses a request with no token for a public imp with 401, and leaves the imp asleep', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.harness.client, { name: 'dev' });

  await ctx.harness.client.imps.sleep({ name: 'dev' });

  await runCLIInProcess({ args: ['expose', 'dev', '--auth', 'token'], env: ctx.env });

  const refused = await waitFor(() => ctx.send('dev', {}));
  const dev = await ctx.harness.client.imps.get({ name: 'dev' });

  expect({ status: refused.status, state: dev.state }).toStrictEqual({
    status: 401,
    state: 'sleeping',
  });
});

test('it wakes and serves a public imp for a request with its token', async () => {
  const ctx = await setupTest();
  const dev = await createReadyImp(ctx.harness.client, { name: 'dev' });

  network.use(
    http.get(`http://${dev.ip}:${String(dev.httpPort)}/`, () =>
      HttpResponse.text('hello from dev'),
    ),
  );

  await ctx.harness.client.imps.sleep({ name: 'dev' });

  const exposed = await runCLIInProcess({
    args: ['expose', 'dev', '--auth', 'token'],
    env: ctx.env,
  });

  const answer = z.object({ credential: z.string() }).parse(JSON.parse(exposed.stdout));

  const served = await waitFor(() =>
    ctx.send('dev', { authorization: `Bearer ${answer.credential}` }),
  );

  const woken = await ctx.harness.client.imps.get({ name: 'dev' });

  expect({ ...served, state: woken.state }).toStrictEqual({
    status: 200,
    body: 'hello from dev',
    state: 'running',
  });
});

test('it answers 404 on the public listener for an imp that is not public, even with the token of one that is', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.harness.client, { name: 'dev' });
  await createReadyImp(ctx.harness.client, { name: 'private' });

  const exposed = await runCLIInProcess({
    args: ['expose', 'dev', '--auth', 'token'],
    env: ctx.env,
  });

  const answer = z.object({ credential: z.string() }).parse(JSON.parse(exposed.stdout));

  const refused = await waitFor(() =>
    ctx.send('private', { authorization: `Bearer ${answer.credential}` }),
  );

  expect(refused.status).toBe(404);
});

test('it shows an exposed imp as public (token) in impz list', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.harness.client, { name: 'dev' });
  await runCLIInProcess({ args: ['expose', 'dev', '--auth', 'token'], env: ctx.env });

  const listed = await runCLIInProcess({ args: ['list', '--human'], env: ctx.env });

  expect(listed).toStrictEqual({
    stdout:
      'NAME  STATE    IMAGE   VCPUS  MEMORY    RAM      DISK     USED  SHARED  CPU  SESSIONS  IP         URL                            NOTE\ndev   running  ubuntu  2      2048 MiB  300 MiB  1.0 MiB  -     -       -    -         10.66.0.2  http://dev.imp.localhost:7080  public (token)\n',
    stderr: '',
    code: 0,
  });
});

test('it answers 404 for the credential of an imp that unexpose took off the public listener', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.harness.client, { name: 'dev' });

  const exposed = await runCLIInProcess({
    args: ['expose', 'dev', '--auth', 'token'],
    env: ctx.env,
  });

  const answer = z.object({ credential: z.string() }).parse(JSON.parse(exposed.stdout));
  const headers = { authorization: `Bearer ${answer.credential}` };

  await runCLIInProcess({ args: ['unexpose', 'dev'], env: ctx.env });

  const refused = await waitFor(() => ctx.send('dev', headers));

  expect(refused.status).toBe(404);
});

test('it says where the imp is public and how to sign in for --human', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.harness.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['expose', 'dev', '--auth', 'basic', '--user', 'ada', '--human'],
    env: ctx.env,
  });

  expect(result).toStrictEqual({
    stdout: expect.stringMatching(
      /^https:\/\/dev\.imp\.example\.com is public\nuser: ada\npassword: \S+\nimpd keeps only a hash; expose the imp again for a new one\.\n$/u,
    ),
    stderr: '',
    code: 0,
  });
});

test('it prints impd’s refusal as one line of JSON on a host with no public address', async () => {
  const ctx = await setupTest();
  const bare = await startTestImpd(ctx.stack, { rootToken: 'root-token-for-bare' });

  await bare.createTestImage('ubuntu');

  await createReadyImp(bare.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['expose', 'dev'],
    env: { IMP_URL: bare.url, IMP_TOKEN: 'root-token-for-bare' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      '{"error":{"kind":"refused","code":"PRECONDITION_FAILED","message":"public imps need IMP_DOMAIN and IMP_PUBLIC_IP on the host"}}\n',
    code: 1,
  });
});

test('it prints the imp that unexpose took off the internet as JSON', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.harness.client, { name: 'dev' });

  await ctx.harness.client.imps.expose({ name: 'dev', auth: 'token' });

  const result = await runCLIInProcess({ args: ['unexpose', 'dev'], env: ctx.env });
  const imp = await ctx.harness.client.imps.get({ name: 'dev' });

  // oxlint-disable-next-line unicorn/prefer-structured-clone -- the wire turns dates into strings, as JSON does
  const sent: unknown = JSON.parse(JSON.stringify(imp));
  const stdout: unknown = JSON.parse(result.stdout);

  expect({ ...result, stdout }).toStrictEqual({ stdout: sent, stderr: '', code: 0 });
  expect(imp.public).toBeUndefined();
});

test('it prints the imp that unexpose took off the internet as a table for --human', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.harness.client, { name: 'dev' });

  await ctx.harness.client.imps.expose({ name: 'dev', auth: 'token' });

  const result = await runCLIInProcess({ args: ['unexpose', 'dev', '--human'], env: ctx.env });

  const rows = result.stdout.trimEnd().split('\n');

  expect({
    rows: rows.map((line) => line.split(/\s+/u).slice(0, 3)),
    stderr: result.stderr,
    code: result.code,
  }).toStrictEqual({
    rows: [
      ['NAME', 'STATE', 'IMAGE'],
      ['dev', 'running', 'ubuntu'],
    ],
    stderr: '',
    code: 0,
  });
});
