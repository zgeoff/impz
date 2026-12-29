import { expect, onTestFinished, test } from 'bun:test';
import type { ImpContract } from '@impz/api';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createORPCClient } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { RouterContractClient } from '@orpc/contract';
import { call as callProcedure } from '@orpc/server';
import invariant from 'tiny-invariant';
import { generateEd25519Key } from '../platform/ssh/generate-ed25519-key';
import { listApiCalls } from '../services/access/storage/list-api-calls';
import {
  removeTokenRecord,
  removeTokenSshKeyRecord,
} from '../services/access/storage/list-token-records';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { buildRemovedAfterAccessPrincipal } from '../test-utils/identity/build-removed-after-access-principal';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const sendToImpd = (request: Request) => harness.impd.api.app.handle(request);

  const signIn = async (token: string): Promise<RouterContractClient<ImpContract>> => {
    const login = await sendToImpd(
      new Request('http://impd.test/rpc/auth/login', {
        method: 'POST',
        headers: { origin: 'http://impd.test', 'content-type': 'application/json' },
        body: JSON.stringify({ json: { token } }),
      }),
    );

    const cookie = login.headers.get('set-cookie')?.split(';')[0];

    invariant(cookie !== undefined);

    return createORPCClient(
      new RPCLink({
        origin: 'http://impd.test',
        url: '/rpc',
        headers: { cookie, 'sec-fetch-site': 'same-origin' },
        fetch: (url, init) => sendToImpd(new Request(url, init)),
      }),
    );
  };

  const buildBearer = (token: string): RouterContractClient<ImpContract> =>
    createORPCClient(
      new RPCLink({
        origin: 'http://impd.test',
        url: '/rpc',
        headers: { authorization: `Bearer ${token}` },
        fetch: (url, init) => sendToImpd(new Request(url, init)),
      }),
    );

  return Object.assign(harness, { signIn, buildBearer });
}

test('it lets the dashboard session of a token grant a listed secret on its imps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-201-0' });

  const made = await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  const browser = await ctx.signIn(made.secret);

  await browser.grants.add({ name: 'dev-a', secret: 'gh' });

  const grants = await ctx.client.grants.listNames({ name: 'dev-a' });

  expect(grants).toStrictEqual(['gh']);
});

test.each([
  [
    'an unlisted secret on its imp',
    'dev-a',
    'npm',
    { code: 'FORBIDDEN', data: { reason: 'not_grantable' } },
  ],
  [
    'a listed secret on another imp',
    'prod',
    'gh',
    { code: 'NOT_FOUND', data: { kind: 'imp', name: 'prod' } },
  ],
])(
  'it refuses the dashboard session of a token a grant of %s',
  async (_label, name, secret, expected) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    await createReadyImp(ctx.client, { name: 'dev-a' });
    await createReadyImp(ctx.client, { name: 'prod' });

    await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-201-0' });
    await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-201-1' });

    const made = await ctx.client.tokens.create({
      name: 'agent',
      scope: 'manage',
      imps: ['dev-*'],
      grantable: ['gh'],
    });

    const browser = await ctx.signIn(made.secret);

    await expect(browser.grants.add({ name, secret })).rejects.toMatchObject(expected);
  },
);

test('it refuses the dashboard session of a token that may grant a fork', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-201-0' });

  const made = await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  const browser = await ctx.signIn(made.secret);

  await expect(browser.imps.fork({ source: 'dev-a', name: 'dev-b' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
    data: { reason: null },
  });
});

test('it puts no secret value in an answer, error, log line or audit row', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev-a' });
  await createReadyImp(ctx.client, { name: 'prod' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-201-0' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-201-1' });

  await ctx.client.secrets.add({
    name: 'gh-api',
    kind: 'custom',
    value: 'sk-synthetic-201-2',
    rules: [{ host: 'api.github.com', header: 'authorization', scheme: 'bearer' }],
  });

  const made = await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh', 'gh-api'],
  });

  const agent = ctx.buildBearer(made.secret);

  const granted = await Promise.allSettled([agent.grants.add({ name: 'dev-a', secret: 'gh' })]);

  const answers = await Promise.allSettled([
    agent.grants.add({ name: 'dev-a', secret: 'gh-api' }),
    agent.grants.add({ name: 'dev-a', secret: 'npm' }),
    agent.grants.add({ name: 'prod', secret: 'gh' }),
    agent.imps.fork({ source: 'dev-a', name: 'dev-b' }),
    agent.grants.listNames({ name: 'dev-a' }),
    agent.secrets.list(),
    agent.tokens.whoami(),
    ctx.client.tokens.list(),
  ]);

  const last = await Promise.allSettled([
    ctx.client.secrets.add({
      name: 'gh-api',
      kind: 'github',
      value: 'sk-synthetic-201-3',
      replace: true,
    }),
    agent.grants.remove({ name: 'dev-a', secret: 'gh' }),
  ]);

  const calls = await listApiCalls(ctx.db, null, 100, null);
  const brokerRows = await ctx.db.selectFrom('broker_audit').selectAll().execute();

  const everything = JSON.stringify([
    made.token,
    granted,
    answers,
    last,
    ctx.rpcFailures.map((failure) => Bun.inspect(failure)),
    ctx.logs,
    calls,
    brokerRows,
  ]);

  expect(calls.map((call) => call.outcome)).toContain('FORBIDDEN');
  expect(everything).toContain('gh-api');
  expect(everything).not.toContain('sk-synthetic-201');
});

test('#grants.add refuses a manage-on-all token that was removed after the access check, and grants nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  await ctx.client.secrets.add({
    name: 'gh',
    kind: 'github',
    value: 'sk-synthetic-9h-2',
  });

  await ctx.client.tokens.create({ name: 'manager', scope: 'manage' });

  const row = await ctx.db
    .selectFrom('tokens')
    .select('id')
    .where('name', '=', 'manager')
    .executeTakeFirstOrThrow();

  const removed = buildRemovedAfterAccessPrincipal(
    buildMockPrincipal({
      credentialId: row.id,
      revokedBy: [row.id],
      grants: [{ scope: 'manage', on: 'all' }],
    }),
    () => removeTokenRecord(ctx.db, row.id),
  );

  const refused = callProcedure(
    ctx.impd.api.router.grants.add,
    { name: 'dev-a', secret: 'gh' },
    { context: { principal: removed, ends: null }, path: ['grants', 'add'] },
  );

  await expect(refused).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const left = await ctx.client.grants.listNames({ name: 'dev-a' });

  expect(left).toStrictEqual([]);
});

test('#grants.add refuses an SSH key removed after the handler began, and grants nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  await ctx.client.secrets.add({
    name: 'gh',
    kind: 'github',
    value: 'sk-synthetic-9h-3',
  });

  await ctx.client.tokens.create({
    name: 'keyed-manager',
    scope: 'manage',
    sshKeys: [generateEd25519Key().public],
  });

  const token = await ctx.db
    .selectFrom('tokens')
    .select('id')
    .where('name', '=', 'keyed-manager')
    .executeTakeFirstOrThrow();

  const key = await ctx.db
    .selectFrom('token_ssh_keys')
    .select('id')
    .where('token_id', '=', token.id)
    .executeTakeFirstOrThrow();

  // An SSH caller has no token row of its own for the grant authority check to read, so only the
  // check in the grant's transaction finds the removal. The removal starts on the read of the
  // grants that the handler's authority lookup makes: the access check reads them twice.
  const removed = buildRemovedAfterAccessPrincipal(
    buildMockPrincipal({
      kind: 'ssh',
      credentialId: key.id,
      revokedBy: [key.id, token.id],
      grants: [{ scope: 'manage', on: 'all' }],
    }),
    () => removeTokenSshKeyRecord(ctx.db, key.id),
    { onRead: 'grants', afterReads: 2 },
  );

  const refused = callProcedure(
    ctx.impd.api.router.grants.add,
    { name: 'dev-a', secret: 'gh' },
    { context: { principal: removed, ends: null }, path: ['grants', 'add'] },
  );

  await expect(refused).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const left = await ctx.client.grants.listNames({ name: 'dev-a' });

  expect(left).toStrictEqual([]);
});
