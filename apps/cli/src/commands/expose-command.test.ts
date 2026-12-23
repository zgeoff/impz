import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMockCertificate } from '@impz/daemon/test-utils/network/create-mock-certificate';
import { network } from '@impz/shared/test-utils/network';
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

  const ports = claimFreePorts(4);
  const publicPort = ports.take();

  const harness = await startTestImpd(stack, {
    dataDir,
    rootToken: 'root-token-for-expose',
    env: {
      // the certificate order and the DNS calls go to a closed port
      IMP_E2E: '1',
      IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'challtestsrv',
      IMP_DNS_API_URL: 'http://127.0.0.1:1',
      IMP_PUBLIC_IP: '203.0.113.7',
      IMP_HTTPS_PORT: String(ports.take()),
      IMP_HTTP_PORT: String(ports.take()),
      IMP_PUBLIC_HTTPS_PORT: String(publicPort),
      IMP_PUBLIC_HTTP_PORT: String(ports.take()),
    },
  });

  await harness.createTestImage('ubuntu');

  const dev = await harness.client.imps.create({ name: 'dev' });

  // the server in the imp
  network.use(
    http.get(`http://${dev.ip}:${String(dev.httpPort)}/`, () =>
      HttpResponse.text('hello from dev'),
    ),
  );

  const send = async (name: string, headers: Readonly<Record<string, string>>) => {
    const response = await fetch(`https://127.0.0.1:${String(publicPort)}/`, {
      headers: { host: `${name}.imp.example.com`, ...headers },
      tls: { rejectUnauthorized: false },
    });

    return { status: response.status, body: await response.text() };
  };

  return { harness, send };
}

test('it serves a public imp on the public listener behind its token, wakes it only with the token, and no other imp there', async () => {
  const ctx = await setupTest();

  await ctx.harness.client.imps.create({ name: 'private' });
  await ctx.harness.client.imps.sleep({ name: 'dev' });

  const exposed = await runCLIInProcess({
    args: ['expose', 'dev', '--auth', 'token', '--json'],
    env: { IMP_URL: ctx.harness.url, IMP_TOKEN: 'root-token-for-expose' },
  });

  const answer = z.object({ credential: z.string() }).parse(JSON.parse(exposed.stdout));

  const refused = await waitFor(() => ctx.send('dev', {}));
  const asleep = await ctx.harness.client.imps.get({ name: 'dev' });
  const other = await ctx.send('private', { authorization: `Bearer ${answer.credential}` });
  const served = await ctx.send('dev', { authorization: `Bearer ${answer.credential}` });
  const awake = await ctx.harness.client.imps.get({ name: 'dev' });

  expect(refused.status).toBe(401);
  expect(asleep.state).toBe('sleeping');
  expect(other.status).toBe(404);
  expect(served).toStrictEqual({ status: 200, body: 'hello from dev' });
  expect(awake.state).toBe('running');
});

test('it shows an exposed imp as public (token) in impz ls', async () => {
  const ctx = await setupTest();

  const env = { IMP_URL: ctx.harness.url, IMP_TOKEN: 'root-token-for-expose' };

  await runCLIInProcess({ args: ['expose', 'dev', '--auth', 'token'], env });

  const listed = await runCLIInProcess({ args: ['ls'], env });

  expect(listed).toStrictEqual({
    stdout:
      'NAME  STATE    IMAGE   VCPUS  MEMORY    RAM      DISK     USED  SHARED  CPU  SESSIONS  IP         URL                            NOTE\ndev   running  ubuntu  2      2048 MiB  300 MiB  1.0 MiB  -     -       -    -         10.66.0.2  http://dev.imp.localhost:7080  public (token)\n',
    stderr: '',
    code: 0,
  });
});

test('it answers 404 for the credential of an imp that unexpose took off the public listener', async () => {
  const ctx = await setupTest();

  const env = { IMP_URL: ctx.harness.url, IMP_TOKEN: 'root-token-for-expose' };

  const exposed = await runCLIInProcess({
    args: ['expose', 'dev', '--auth', 'token', '--json'],
    env,
  });

  const answer = z.object({ credential: z.string() }).parse(JSON.parse(exposed.stdout));
  const headers = { authorization: `Bearer ${answer.credential}` };

  const served = await waitFor(async () => {
    const response = await ctx.send('dev', headers);

    expect(response.status).toBe(200);

    return response;
  });

  const unexposed = await runCLIInProcess({ args: ['unexpose', 'dev'], env });
  const refused = await ctx.send('dev', headers);

  expect(served).toStrictEqual({ status: 200, body: 'hello from dev' });
  expect(unexposed.code).toBe(0);
  expect(refused.status).toBe(404);
});
