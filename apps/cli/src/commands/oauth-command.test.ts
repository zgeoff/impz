import { expect, onTestFinished, test } from 'bun:test';
import { faker } from '@faker-js/faker';
import { seedUncleanOAuthClient } from '@impz/daemon/test-utils';
import { seedOAuthGrant } from '@impz/daemon/test-utils/identity/seed-oauth-grant';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = faker.string.alphanumeric(32);

  // impd's own public listener takes a port below the imps' ports
  const publicPort = claimFreePorts(1).take();

  const harness = await startTestImpd(stack, {
    rootToken,
    env: { IMP_MCP_PUBLIC_URL: 'https://imp.example', IMP_MCP_PUBLIC_PORT: String(publicPort) },
  });

  const run = (...args: string[]) =>
    runCLIInProcess({
      args: ['oauth', ...args],
      env: { IMP_URL: harness.url, IMP_TOKEN: rootToken },
    });

  const server = harness.impd.oauth.server;

  invariant(server);

  return {
    run,
    addGrant: (input: Parameters<typeof seedOAuthGrant>[1]) => seedOAuthGrant(server, input),
    addUncleanClient: (input: Parameters<typeof seedUncleanOAuthClient>[1]) =>
      seedUncleanOAuthClient(harness.db, input),
  };
}

test('it prints an enrollment token and the page to enter it on', async () => {
  const ctx = await setupTest();
  const result = await ctx.run('passkey', 'enroll');

  expect(result).toStrictEqual({
    stdout: expect.stringMatching(
      /^token: \S+\nopen https:\/\/imp\.example\/enroll, enter the token, and enroll a passkey; the token works once\n$/v,
    ),
    stderr: '',
    code: 0,
  });
});

test('it lists no passkey before one is enrolled', async () => {
  const ctx = await setupTest();
  const result = await ctx.run('passkey', 'ls');

  expect(result).toStrictEqual({ stdout: 'ID  CREATED  LAST USED\n', stderr: '', code: 0 });
});

test('it resets the passkeys', async () => {
  const ctx = await setupTest();

  await ctx.run('passkey', 'reset');

  const listed = await ctx.run('passkey', 'ls');

  expect(listed.stdout).toBe('ID  CREATED  LAST USED\n');
});

test.each([
  [
    'an http redirect URI off loopback',
    ['client', 'add', 'conn', '--redirect-uri', 'http://client.example/cb'],
    'impz: --redirect-uri takes https URLs, or http on a loopback host, with no fragment; not http://client.example/cb',
  ],
  [
    'a redirect URI with a fragment',
    ['client', 'set', 'conn', '--redirect-uri', 'https://client.example/cb#x'],
    'impz: --redirect-uri takes https URLs, or http on a loopback host, with no fragment; not https://client.example/cb#x',
  ],
])('it refuses %s before it calls impd', async (_case, args, message) => {
  const result = await runCLIInProcess({
    args: ['oauth', ...args],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({ stdout: '', stderr: `${message}\n`, code: 2 });
});

test('it refuses a client name that two clients hold, and lists their client IDs', async () => {
  const ctx = await setupTest();

  await ctx.addUncleanClient({ clientID: 'impc_tabbed', name: '  Spaced\tOrchard  ' });
  await ctx.addUncleanClient({ clientID: 'impc_spaced', name: 'Spaced Orchard' });

  const result = await ctx.run('client', 'rm', 'Spaced Orchard');

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: CONFLICT: 2 clients are named Spaced Orchard: impc_tabbed, impc_spaced; name one by its client ID\n',
    code: 1,
  });
});

test('it removes a client by its client ID, and keeps the client whose name cleans alike', async () => {
  const ctx = await setupTest();

  await ctx.addUncleanClient({ clientID: 'impc_tabbed', name: '  Spaced\tOrchard  ' });
  await ctx.addUncleanClient({ clientID: 'impc_spaced', name: 'Spaced Orchard' });
  await ctx.run('client', 'rm', 'impc_tabbed');

  const listed = await ctx.run('client', 'ls', '--json');

  expect(JSON.parse(listed.stdout)).toStrictEqual([
    expect.objectContaining({ clientId: 'impc_spaced', name: 'Spaced Orchard' }),
  ]);
});

test('it replaces the redirect URIs of a client named by its client ID', async () => {
  const ctx = await setupTest();

  await ctx.addUncleanClient({ clientID: 'impc_tabbed', name: '  Spaced\tOrchard  ' });
  await ctx.addUncleanClient({ clientID: 'impc_spaced', name: 'Spaced Orchard' });

  const result = await ctx.run(
    'client',
    'set',
    'impc_spaced',
    '--redirect-uri',
    'https://client.example/next',
    '--json',
  );

  expect(JSON.parse(result.stdout)).toStrictEqual([
    expect.objectContaining({
      clientId: 'impc_spaced',
      redirectUris: ['https://client.example/next'],
    }),
  ]);
});

test('it lists a grant with its client, what approved it and its scope', async () => {
  const ctx = await setupTest();

  await ctx.addGrant({ scope: 'exec', imps: ['dev-*'] });

  const listed = await ctx.run('grant', 'ls', '--json');

  expect(JSON.parse(listed.stdout)).toStrictEqual([
    {
      id: expect.any(String),
      client: expect.stringMatching(/^client-/v),
      approvedBy: 'passkey',
      scope: 'exec',
      createdAt: expect.any(String),
      lastUsedAt: null,
    },
  ]);
});

test('it ends a grant by its ID, and lists it no more', async () => {
  const ctx = await setupTest();

  await ctx.addGrant({ scope: 'read', imps: ['*'] });

  const before = await ctx.run('grant', 'ls', '--json');

  const [grant] = z.array(z.object({ id: z.string() })).parse(JSON.parse(before.stdout));

  invariant(grant);

  const removed = await ctx.run('grant', 'rm', grant.id);
  const after = await ctx.run('grant', 'ls', '--json');

  expect(removed).toStrictEqual({ stdout: '', stderr: '', code: 0 });
  expect(JSON.parse(after.stdout)).toStrictEqual([]);
});
