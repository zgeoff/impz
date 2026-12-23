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
      args: ['auth', ...args],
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
  const result = await ctx.run('passkey', 'enroll', '--human');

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
  const result = await ctx.run('passkey', 'list', '--human');

  expect(result).toStrictEqual({ stdout: 'ID  CREATED  LAST USED\n', stderr: '', code: 0 });
});

test('it resets the passkeys', async () => {
  const ctx = await setupTest();

  await ctx.run('passkey', 'reset');

  const listed = await ctx.run('passkey', 'list');

  expect(listed.stdout).toBe('[]\n');
});

test.each([
  [
    'an http redirect URI off loopback',
    ['client', 'add', 'conn', '--redirect-uri', 'http://client.example/cb'],
    'impz: --redirect-uri takes https URLs, or http on a loopback host, with no fragment; not http://client.example/cb',
  ],
  [
    'a redirect URI with a fragment',
    ['client', 'update', 'conn', '--redirect-uri', 'https://client.example/cb#x'],
    'impz: --redirect-uri takes https URLs, or http on a loopback host, with no fragment; not https://client.example/cb#x',
  ],
])('it refuses %s before it calls impd', async (_case, args, message) => {
  const result = await runCLIInProcess({
    args: ['auth', ...args, '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({ stdout: '', stderr: `${message}\n`, code: 2 });
});

test('it refuses a client name that two clients hold, and lists their client IDs', async () => {
  const ctx = await setupTest();

  await ctx.addUncleanClient({ clientID: 'impc_tabbed', name: '  Spaced\tOrchard  ' });
  await ctx.addUncleanClient({ clientID: 'impc_spaced', name: 'Spaced Orchard' });

  const result = await ctx.run('client', 'remove', 'Spaced Orchard');

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      '{"error":{"kind":"refused","code":"CONFLICT","message":"2 clients are named Spaced Orchard: impc_tabbed, impc_spaced; name one by its client ID","data":{"kind":"oauth-client","name":"Spaced Orchard"}}}\n',
    code: 1,
  });
});

test('it removes a client by its client ID, and keeps the client whose name cleans alike', async () => {
  const ctx = await setupTest();

  await ctx.addUncleanClient({ clientID: 'impc_tabbed', name: '  Spaced\tOrchard  ' });
  await ctx.addUncleanClient({ clientID: 'impc_spaced', name: 'Spaced Orchard' });
  await ctx.run('client', 'remove', 'impc_tabbed');

  const listed = await ctx.run('client', 'list');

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
    'update',
    'impc_spaced',
    '--redirect-uri',
    'https://client.example/next',
  );

  expect(JSON.parse(result.stdout)).toStrictEqual(
    expect.objectContaining({
      clientId: 'impc_spaced',
      redirectUris: ['https://client.example/next'],
    }),
  );
});

test('it lists a grant with its client, what approved it and its scope', async () => {
  const ctx = await setupTest();

  await ctx.addGrant({ scope: 'exec', imps: ['dev-*'] });

  const listed = await ctx.run('grant', 'list');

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

  const before = await ctx.run('grant', 'list');

  const [grant] = z.array(z.object({ id: z.string() })).parse(JSON.parse(before.stdout));

  invariant(grant);

  const removed = await ctx.run('grant', 'remove', grant.id, '--human');
  const after = await ctx.run('grant', 'list');

  expect(removed).toStrictEqual({ stdout: '', stderr: '', code: 0 });
  expect(JSON.parse(after.stdout)).toStrictEqual([]);
});

test('it prints an enrollment as one line of JSON', async () => {
  const ctx = await setupTest();
  const result = await ctx.run('passkey', 'enroll');

  expect(result.stdout.split('\n')).toStrictEqual([
    expect.stringMatching(/^\{.*"token":.*\}$/v),
    '',
  ]);
});

test('it lists the clients as a table with --human', async () => {
  const ctx = await setupTest();

  await ctx.addUncleanClient({ clientID: 'impc_spaced', name: 'Spaced Orchard' });

  const result = await ctx.run('client', 'list', '--human');

  expect(result.stdout).toInclude('impc_spaced');
  expect(result.stdout).toStartWith('NAME');
});
