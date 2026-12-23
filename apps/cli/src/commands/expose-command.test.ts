import { expect, onTestFinished, test } from 'bun:test';
import { createStubCloudflareApi } from '@impz/daemon/test-utils';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startImpdHost } from '../test-utils/start-impd-host';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const cloudflare = createStubCloudflareApi({ tokens: ['unused'] });

  await cloudflare.zones.create({ name: 'imp.example.com' });

  network.use(...cloudflare.handlers);

  // a domain and a public address, so impd can expose the imp; a closed ACME
  // port, so impd's certificate order never leaves the host
  const box = await startImpdHost(stack, {
    env: {
      IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    },
  });

  await box.createTestImage('base');

  return { stack, box, env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken } };
}

test('#expose prints the public URL and its credential as JSON', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.box.client, { name: 'dev' });

  const result = await runCLIInProcess({ args: ['expose', 'dev'], env: ctx.env });

  const stdout: unknown = JSON.parse(result.stdout);

  expect({ ...result, stdout }).toStrictEqual({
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

test('#expose says where the imp is public and how to sign in for --human', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.box.client, { name: 'dev' });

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

test('#expose prints impd’s refusal as one line of JSON on a host with no public address', async () => {
  const ctx = await setupTest();
  const bare = await startImpdHost(ctx.stack, { env: {} });

  await bare.createTestImage('base');

  await createReadyImp(bare.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['expose', 'dev'],
    env: { IMP_URL: bare.url, IMP_TOKEN: bare.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      '{"error":{"kind":"refused","code":"PRECONDITION_FAILED","message":"public imps need IMP_DOMAIN and IMP_PUBLIC_IP on the host"}}\n',
    code: 1,
  });
});

test('#unexpose takes the imp off the internet and prints it as JSON', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.box.client, { name: 'dev' });

  await ctx.box.client.imps.expose({ name: 'dev', auth: 'token' });

  const result = await runCLIInProcess({ args: ['unexpose', 'dev'], env: ctx.env });
  const imp = await ctx.box.client.imps.get({ name: 'dev' });

  // oxlint-disable-next-line unicorn/prefer-structured-clone -- the wire turns dates into strings, as JSON does
  const sent: unknown = JSON.parse(JSON.stringify(imp));
  const stdout: unknown = JSON.parse(result.stdout);

  expect({ ...result, stdout }).toStrictEqual({ stdout: sent, stderr: '', code: 0 });
  expect(imp.public).toBeUndefined();
});

test('#unexpose prints the imp as a table for --human', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.box.client, { name: 'dev' });

  await ctx.box.client.imps.expose({ name: 'dev', auth: 'token' });

  const result = await runCLIInProcess({ args: ['unexpose', 'dev', '--human'], env: ctx.env });

  const rows = result.stdout.trimEnd().split('\n');

  expect({
    rows: rows.map((line) => line.split(/\s+/u).slice(0, 3)),
    stderr: result.stderr,
    code: result.code,
  }).toStrictEqual({
    rows: [
      ['NAME', 'STATE', 'IMAGE'],
      ['dev', 'running', 'base'],
    ],
    stderr: '',
    code: 0,
  });
});
