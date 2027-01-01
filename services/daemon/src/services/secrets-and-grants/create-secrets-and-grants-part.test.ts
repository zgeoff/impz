import { expect, onTestFinished, test } from 'bun:test';
import type { ImpContract } from '@impz/api';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createORPCClient } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { RouterContractClient } from '@orpc/contract';
import invariant from 'tiny-invariant';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { seedUnparsableGrantFilters } from '../../test-utils/platform/seed-unparsable-grant-filters';
import { listApiCalls } from '../../test-utils/services/list-api-calls';
import { removeTokenRecord } from '../../test-utils/services/remove-token-record';
import { seedGrant } from '../../test-utils/services/seed-grant';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const impQueries = buildQueryGate('imps');

  const harness = await startTestImpd(stack, { wrapDatabase: impQueries.wrap });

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

  return Object.assign(harness, { signIn, buildBearer, impQueries });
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

  // booleans, so that a failure prints no value
  expect(everything.includes('gh-api')).toBeTrue();
  expect(everything.includes('sk-synthetic-201')).toBeFalse();
});

test('#secrets.list names to a caller whose grant covers dev-* only the imps that match, and none of a project imp that shares a name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev-a', image: 'base' });
  await createReadyImp(ctx.client, { name: 'dev-b', image: 'base' });
  await createReadyImp(ctx.client, { name: 'prod-a', image: 'base' });
  await seedProjectImp(ctx, { name: 'dev-b', project: 'shop' });
  await seedProjectImp(ctx, { name: 'dev-c', project: 'shop' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-201-0' });
  await ctx.client.grants.add({ name: 'dev-a', secret: 'gh' });
  await ctx.client.grants.add({ name: 'dev-b', secret: 'gh' });
  await ctx.client.grants.add({ name: 'prod-a', secret: 'gh' });

  await seedGrant(ctx, 'shop/dev-c', 'gh');

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const listed = await ctx.buildBearer(made.secret).secrets.list();

  expect(listed).toStrictEqual([
    {
      name: 'gh',
      kind: 'static',
      rules: expect.toBeArray(),
      env: expect.toBeArray(),
      imps: ['dev-a', 'dev-b'],
      createdAt: expect.toBeDate(),
      generation: expect.toBeString(),
    },
  ]);
});

test.each(['receiving', 'moved'] as const)(
  '#secrets.list names no imp that is %s',
  async (state) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    const hidden = await createReadyImp(ctx.client, { name: 'dev-a' });

    await createReadyImp(ctx.client, { name: 'dev-b' });

    await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-201-0' });
    await ctx.client.grants.add({ name: 'dev-a', secret: 'gh' });
    await ctx.client.grants.add({ name: 'dev-b', secret: 'gh' });

    await updateImpMove(ctx.db, hidden.id, state);

    const listed = await ctx.client.secrets.list();

    expect(listed.map((secret) => secret.imps)).toStrictEqual([['dev-b']]);
  },
);

test('#secrets.add refuses a token limited to some imps', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  await expect(
    ctx
      .buildBearer(made.secret)
      .secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-201-0' }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const left = await ctx.client.secrets.list();

  expect(left).toStrictEqual([]);
});

test('#grants.listNames names a grant whose filter cannot be read', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev-a' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-names' });
  await ctx.client.grants.add({ name: 'dev-a', secret: 'gh' });

  await seedUnparsableGrantFilters(ctx, imp.id);

  await expect(ctx.client.grants.listNames({ name: 'dev-a' })).resolves.toStrictEqual(['gh']);
});

test('#grants.add refuses a manage-on-all token removed after the call was let in, and grants nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-9h-2' });

  const made = await ctx.client.tokens.create({ name: 'manager', scope: 'manage' });

  const principal = ctx.impd.tokens.authenticate(made.secret);

  invariant(principal);

  ctx.impQueries.arm();

  const adding = Promise.allSettled([
    ctx.buildBearer(made.secret).grants.add({ name: 'dev-a', secret: 'gh' }),
  ]);

  await ctx.impQueries.reached;
  await removeTokenRecord(ctx.db, principal.credentialId);

  ctx.impQueries.release();

  const outcome = await adding;

  expect(outcome).toStrictEqual([
    { status: 'rejected', reason: expect.objectContaining({ code: 'UNAUTHORIZED' }) },
  ]);

  const left = await ctx.client.grants.listNames({ name: 'dev-a' });

  expect(left).toStrictEqual([]);
});
