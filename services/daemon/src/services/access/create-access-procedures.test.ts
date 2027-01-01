import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { procedureOwners } from '@impz/api';
import type { ImpContract } from '@impz/api';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createORPCClient } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { RouterContractClient } from '@orpc/contract';
import { isRecord } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { readImpByName } from '../../core/rows/list-imps';
import { listTokenRecords } from '../../test-utils/identity/list-token-records';
import { removeTokenRecord } from '../../test-utils/identity/remove-token-record';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { readStoredSecret } from '../../test-utils/secrets/read-stored-secret';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const tokenQueries = buildQueryGate('tokens');

  const harness = await startTestImpd(stack, {
    wrapDatabase: tokenQueries.wrap,
  });

  const sendToImpd = (request: Request) => harness.impd.api.app.handle(request);

  return Object.assign(harness, {
    sendToImpd,
    tokenQueries,
    buildClient: (secret: string): RouterContractClient<ImpContract> =>
      createORPCClient(
        new RPCLink({
          origin: 'http://impd.test',
          url: '/rpc',
          headers: { authorization: `Bearer ${secret}` },
          fetch: (url, init) => sendToImpd(new Request(url, init)),
        }),
      ),
  });
}

test('it registers every token procedure and the call audit with Access', async () => {
  const ctx = await setupTest();

  const part = ctx.impd.apiParts.parts.find((entry) => entry.name === 'access');
  const handlers = part?.procedures;

  invariant(isRecord(handlers));
  invariant(isRecord(handlers['tokens']) && isRecord(handlers['audit']));

  expect({
    declared: Object.entries(procedureOwners)
      .filter(([, owner]) => owner === 'access')
      .map(([path]) => path)
      .toSorted(),
    tokens: Object.keys(handlers['tokens']).toSorted(),
    audit: Object.keys(handlers['audit']),
  }).toStrictEqual({
    declared: [
      'audit.calls',
      'tokens.addKey',
      'tokens.create',
      'tokens.list',
      'tokens.remove',
      'tokens.removeKey',
      'tokens.update',
      'tokens.whoami',
    ],
    tokens: ['addKey', 'create', 'list', 'remove', 'removeKey', 'update', 'whoami'],
    audit: ['calls'],
  });
});

test.each([
  ['tokens.list', 'manage'],
  ['audit.calls', 'read'],
] as const)(
  'it refuses %s after the caller’s token row disappears before revocation is published',
  async (procedure, scope) => {
    const ctx = await setupTest();
    const token = await ctx.client.tokens.create({ name: 'caller', scope });

    const principal = ctx.impd.tokens.authenticate(token.secret);
    const caller = ctx.buildClient(token.secret);

    const handlers = {
      'tokens.list': () => caller.tokens.list(),
      'audit.calls': () => caller.audit.calls({}),
    };

    invariant(principal);

    ctx.tokenQueries.arm();

    const pending = Promise.allSettled([handlers[procedure]()]);

    await ctx.tokenQueries.reached;
    await removeTokenRecord(ctx.db, principal.credentialId);

    ctx.tokenQueries.release();

    const outcome = await pending;

    expect(outcome).toStrictEqual([
      { status: 'rejected', reason: expect.objectContaining({ code: 'UNAUTHORIZED' }) },
    ]);
  },
);

test('it lets a host-wide manage token change another token’s list', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-119-1' });

  await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  const admin = await ctx.client.tokens.create({ name: 'admin', scope: 'manage' });

  const caller: RouterContractClient<ImpContract> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: { authorization: `Bearer ${admin.secret}` },
      fetch: (url, init) => ctx.sendToImpd(new Request(url, init)),
    }),
  );

  const updated = await caller.tokens.update({ name: 'agent', grantable: ['gh', 'npm'] });

  expect(updated.grantable).toStrictEqual(['gh', 'npm']);
});

test.each([
  [
    'a host-wide exec token',
    { scope: 'exec' as const },
    {
      code: 'FORBIDDEN',
      data: { reason: 'scope', closest: { scope: 'exec', on: 'all' } },
    },
  ],
  [
    'a dev-* manage token',
    { scope: 'manage' as const, imps: ['dev-*'] },
    { code: 'FORBIDDEN', data: { reason: null, closest: null } },
  ],
  [
    'a dev-* manage token that may grant',
    { scope: 'manage' as const, imps: ['dev-*'], grantable: ['gh', 'npm'] },
    { code: 'FORBIDDEN', data: { reason: null, closest: null } },
  ],
])('it refuses a list change from %s', async (_label, options, refusal) => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-119-1' });

  await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  const made = await ctx.client.tokens.create({ name: 'caller', ...options });

  const caller: RouterContractClient<ImpContract> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: { authorization: `Bearer ${made.secret}` },
      fetch: (url, init) => ctx.sendToImpd(new Request(url, init)),
    }),
  );

  await expect(
    caller.tokens.update({ name: 'agent', grantable: ['gh', 'npm'] }),
  ).rejects.toMatchObject(refusal);
});

test('it lets a host-wide manage token grant on any imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'prod' });

  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-119-1' });

  const admin = await ctx.client.tokens.create({ name: 'admin', scope: 'manage' });

  const caller: RouterContractClient<ImpContract> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: { authorization: `Bearer ${admin.secret}` },
      fetch: (url, init) => ctx.sendToImpd(new Request(url, init)),
    }),
  );

  await caller.grants.add({ name: 'prod', secret: 'npm' });

  const grants = await ctx.client.grants.listNames({ name: 'prod' });

  expect(grants).toStrictEqual(['npm']);
});

test.each([
  [
    'a host-wide exec token',
    { scope: 'exec' as const },
    { code: 'FORBIDDEN', data: { reason: 'scope' } },
  ],
  ['a dev-* manage token', { scope: 'manage' as const, imps: ['dev-*'] }, { code: 'NOT_FOUND' }],
  [
    'a dev-* manage token that may grant',
    { scope: 'manage' as const, imps: ['dev-*'], grantable: ['gh', 'npm'] },
    { code: 'NOT_FOUND' },
  ],
])('it refuses a grant on prod from %s', async (_label, options, refusal) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'prod' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-119-1' });

  const made = await ctx.client.tokens.create({ name: 'caller', ...options });

  const caller: RouterContractClient<ImpContract> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: { authorization: `Bearer ${made.secret}` },
      fetch: (url, init) => ctx.sendToImpd(new Request(url, init)),
    }),
  );

  await expect(caller.grants.add({ name: 'prod', secret: 'npm' })).rejects.toMatchObject(refusal);
});

test('it leaves the list as it was after a refused change', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });

  await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  const dev = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const caller: RouterContractClient<ImpContract> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: { authorization: `Bearer ${dev.secret}` },
      fetch: (url, init) => ctx.sendToImpd(new Request(url, init)),
    }),
  );

  await expect(caller.tokens.update({ name: 'agent', grantable: [] })).toReject();

  const tokens = await ctx.client.tokens.list();

  expect(tokens.find((token) => token.name === 'agent')?.grantable).toStrictEqual(['gh']);
});

test('it revokes a secret taken off the list on the token’s imps only', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev-a' });
  await createReadyImp(ctx.client, { name: 'dev-b' });
  await createReadyImp(ctx.client, { name: 'prod' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-119-1' });

  const made = await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh', 'npm'],
  });

  const agent: RouterContractClient<ImpContract> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: { authorization: `Bearer ${made.secret}` },
      fetch: (url, init) => ctx.sendToImpd(new Request(url, init)),
    }),
  );

  await agent.grants.add({ name: 'dev-a', secret: 'gh' });
  await agent.grants.add({ name: 'dev-a', secret: 'npm' });
  await ctx.client.grants.add({ name: 'dev-b', secret: 'gh' });
  await ctx.client.grants.add({ name: 'prod', secret: 'gh' });

  const devA = await readImpByName(ctx.db, 'dev-a');
  const prod = await readImpByName(ctx.db, 'prod');

  invariant(devA);
  invariant(prod);

  const before = await ctx.impd.secrets.isGranted(devA.id, 'api.github.com');
  const updated = await ctx.client.tokens.update({ name: 'agent', grantable: ['npm'] });
  const devAGrants = await ctx.client.grants.listNames({ name: 'dev-a' });
  const devBGrants = await ctx.client.grants.listNames({ name: 'dev-b' });
  const prodGrants = await ctx.client.grants.listNames({ name: 'prod' });
  const devAGithub = await ctx.impd.secrets.isGranted(devA.id, 'api.github.com');
  const devANpm = await ctx.impd.secrets.isGranted(devA.id, 'registry.npmjs.org');
  const prodGithub = await ctx.impd.secrets.isGranted(prod.id, 'api.github.com');

  expect(before).toBeTrue();
  expect(updated.grantable).toStrictEqual(['npm']);
  expect(devAGrants).toStrictEqual(['npm']);
  expect(devBGrants).toStrictEqual([]);
  expect(prodGrants).toStrictEqual(['gh']);
  expect(devAGithub).toBeFalse();
  expect(devANpm).toBeTrue();
  expect(prodGithub).toBeTrue();
});

test('it drops a withdrawn secret from an imp marked for a move', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev-a' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });

  await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  await ctx.client.grants.add({ name: 'dev-a', secret: 'gh' });

  await updateImpMove(ctx.db, imp.id, 'sending');

  const updated = await ctx.client.tokens.update({ name: 'agent', grantable: [] });
  const row = await readImpByName(ctx.db, 'dev-a');

  expect({
    grantable: updated.grantable,
    isGranted: await ctx.impd.secrets.isGranted(imp.id, 'api.github.com'),
    claimed: row?.claim?.refusal.code,
  }).toStrictEqual({ grantable: [], isGranted: false, claimed: 'MOVING' });
});

test('it refuses a grant of a secret taken off the list', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-119-1' });

  const made = await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh', 'npm'],
  });

  await ctx.client.tokens.update({ name: 'agent', grantable: ['npm'] });

  const agent: RouterContractClient<ImpContract> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: { authorization: `Bearer ${made.secret}` },
      fetch: (url, init) => ctx.sendToImpd(new Request(url, init)),
    }),
  );

  await expect(agent.grants.add({ name: 'dev-a', secret: 'gh' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
    data: { reason: 'not_grantable' },
  });
});

test('it refuses a list entry a rebind left stale', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });

  const made = await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  await ctx.client.secrets.add({
    name: 'gh',
    kind: 'custom',
    value: 'sk-synthetic-119-0',
    rules: [{ host: 'api.github.com', header: 'authorization', scheme: 'bearer' }],
    replace: true,
    rebind: true,
  });

  const agent: RouterContractClient<ImpContract> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: { authorization: `Bearer ${made.secret}` },
      fetch: (url, init) => ctx.sendToImpd(new Request(url, init)),
    }),
  );

  await expect(agent.grants.add({ name: 'dev-a', secret: 'gh' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
    data: { reason: 'not_grantable' },
  });
});

test('it binds each entry to its secret’s generation at the update', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-119-1' });

  await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  await ctx.client.secrets.add({
    name: 'gh',
    kind: 'custom',
    value: 'sk-synthetic-119-0',
    rules: [{ host: 'api.github.com', header: 'authorization', scheme: 'bearer' }],
    replace: true,
    rebind: true,
  });

  await ctx.client.tokens.update({ name: 'agent', grantable: ['gh', 'npm'] });

  const gh = await readStoredSecret(ctx.db, 'gh');
  const npm = await readStoredSecret(ctx.db, 'npm');
  const records = await listTokenRecords(ctx.db);

  invariant(gh);
  invariant(npm);

  expect(records.find((record) => record.name === 'agent')?.grantable).toStrictEqual([
    { name: 'gh', generation: gh.generation },
    { name: 'npm', generation: npm.generation },
  ]);
});

test('it binds the same generations as a token made after the update', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-119-1' });

  await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  await ctx.client.secrets.add({
    name: 'gh',
    kind: 'custom',
    value: 'sk-synthetic-119-0',
    rules: [{ host: 'api.github.com', header: 'authorization', scheme: 'bearer' }],
    replace: true,
    rebind: true,
  });

  await ctx.client.tokens.update({ name: 'agent', grantable: ['gh', 'npm'] });

  await ctx.client.tokens.create({
    name: 'fresh',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh', 'npm'],
  });

  const records = await listTokenRecords(ctx.db);

  const agent = records.find((record) => record.name === 'agent');
  const fresh = records.find((record) => record.name === 'fresh');

  invariant(agent);

  expect(fresh?.grantable).toStrictEqual(agent.grantable);
});

test('it lets the token grant each secret on its updated list', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev-a' });
  await createReadyImp(ctx.client, { name: 'dev-b' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-119-1' });

  const made = await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  await ctx.client.secrets.add({
    name: 'gh',
    kind: 'custom',
    value: 'sk-synthetic-119-0',
    rules: [{ host: 'api.github.com', header: 'authorization', scheme: 'bearer' }],
    replace: true,
    rebind: true,
  });

  await ctx.client.tokens.update({ name: 'agent', grantable: ['gh', 'npm'] });

  const agent: RouterContractClient<ImpContract> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: { authorization: `Bearer ${made.secret}` },
      fetch: (url, init) => ctx.sendToImpd(new Request(url, init)),
    }),
  );

  await agent.grants.add({ name: 'dev-a', secret: 'gh' });
  await agent.grants.add({ name: 'dev-b', secret: 'npm' });

  const devAGrants = await ctx.client.grants.listNames({ name: 'dev-a' });
  const devBGrants = await ctx.client.grants.listNames({ name: 'dev-b' });

  expect(devAGrants).toStrictEqual(['gh']);
  expect(devBGrants).toStrictEqual(['npm']);
});

test('it records each change in the API audit log, refused or made', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-119-1' });

  await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  const dev = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const caller: RouterContractClient<ImpContract> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: { authorization: `Bearer ${dev.secret}` },
      fetch: (url, init) => ctx.sendToImpd(new Request(url, init)),
    }),
  );

  await ctx.client.tokens.update({ name: 'agent', grantable: ['npm'] });

  await expect(caller.tokens.update({ name: 'agent', grantable: [] })).toReject();

  const calls = await ctx.client.audit.calls({});

  expect(
    calls
      .filter((call) => call.procedure === 'tokens.update')
      .map((call) => ({ actor: call.actor, actorName: call.actorName, outcome: call.outcome })),
  ).toIncludeSameMembers([
    { actor: 'token', actorName: 'root', outcome: 'ok' },
    { actor: 'token', actorName: 'dev', outcome: 'FORBIDDEN' },
  ]);

  expect(JSON.stringify(calls)).not.toContain('sk-synthetic-119');
});

test('it keeps the token’s id, hash and creation time through an update', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-119-1' });

  await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  const [before] = await listTokenRecords(ctx.db);

  invariant(before);

  await ctx.client.tokens.update({ name: 'agent', grantable: ['gh', 'npm'] });

  const [after] = await listTokenRecords(ctx.db);

  expect(after?.id).toBe(before.id);
  expect(after?.secretHash).toBe(before.secretHash);
  expect(after?.createdAt).toStrictEqual(before.createdAt);
});

test('it answers an update with the token and never its secret', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-119-1' });

  const made = await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  const updated = await ctx.client.tokens.update({ name: 'agent', grantable: ['gh', 'npm'] });

  expect(updated.name).toBe('agent');
  expect(JSON.stringify(updated)).not.toContain(made.secret);
});

test('it lets the old bearer read the new list after an update', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-119-1' });

  const made = await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  const agent: RouterContractClient<ImpContract> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: { authorization: `Bearer ${made.secret}` },
      fetch: (url, init) => ctx.sendToImpd(new Request(url, init)),
    }),
  );

  await ctx.client.tokens.update({ name: 'agent', grantable: ['gh', 'npm'] });

  const identity = await agent.tokens.whoami();

  expect(identity).toStrictEqual({
    kind: 'token',
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh', 'npm'],
    imageRefPrefix: null,
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
  });
});

test('it keeps the updated list for the old bearer after a restart', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-119-1' });

  const made = await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  await ctx.client.tokens.update({ name: 'agent', grantable: ['gh', 'npm'] });
  await ctx.restartImpd();

  const agent = ctx.buildClient(made.secret);

  const identity = await agent.tokens.whoami();

  expect(identity).toStrictEqual({
    kind: 'token',
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh', 'npm'],
    imageRefPrefix: null,
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
  });
});

test('it refuses in the transaction a grant checked before an update took its secret off', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-119-1' });

  const token = await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh', 'npm'],
  });

  // holds the call after its token was read, and before its transaction starts
  ctx.tokenQueries.arm('imps');

  const adding = Promise.allSettled([
    ctx.buildClient(token.secret).grants.add({ name: 'dev-a', secret: 'gh' }),
  ]);

  await ctx.tokenQueries.reached;

  await ctx.client.tokens.update({ name: 'agent', grantable: ['npm'] });

  ctx.tokenQueries.release();

  const outcome = await adding;

  expect(outcome).toStrictEqual([
    {
      status: 'rejected',
      reason: expect.objectContaining({
        code: 'FORBIDDEN',
        data: expect.objectContaining({ reason: 'not_grantable' }),
      }),
    },
  ]);

  const devAGrants = await ctx.client.grants.listNames({ name: 'dev-a' });

  expect(devAGrants).toStrictEqual([]);
});

test.each([
  ['a host-wide token', 'BAD_REQUEST', 'admin', ['gh']],
  ['a token without manage', 'BAD_REQUEST', 'runner', ['gh']],
  ['a secret that does not exist', 'NOT_FOUND', 'agent', ['nope']],
  ['a token that does not exist', 'NOT_FOUND', 'nobody', []],
  ['a list that names a secret twice', 'BAD_REQUEST', 'agent', ['gh', 'gh']],
  ['the root token', 'NOT_FOUND', 'root', []],
])('it refuses an update of %s with %s', async (_label, code, name, grantable) => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });

  await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  await ctx.client.tokens.create({ name: 'admin', scope: 'manage' });
  await ctx.client.tokens.create({ name: 'runner', scope: 'exec', imps: ['dev-*'] });

  await expect(ctx.client.tokens.update({ name, grantable })).rejects.toMatchObject({ code });
});

test('it clears the list with an empty update', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });

  await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
    grantable: ['gh'],
  });

  const cleared = await ctx.client.tokens.update({ name: 'agent', grantable: [] });
  const records = await listTokenRecords(ctx.db);

  expect(cleared.grantable).toStrictEqual([]);
  expect(records.find((record) => record.name === 'agent')?.grantable).toStrictEqual([]);
});

test('#tokens.create makes a token whose grants reach a project imp and nothing else', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });
  await seedProjectImp(ctx, { name: 'pr-142' });

  const made = await ctx.client.tokens.create({
    name: 'ci',
    grants: [{ scope: 'exec', on: { projects: ['shop'] } }],
  });

  const caller = ctx.buildClient(made.secret);

  const imp = await caller.imps.get({ name: 'shop/pr-142' });

  expect(imp).toMatchObject({ name: 'pr-142', project: 'shop' });

  await expect(caller.imps.get({ name: 'pr-142' })).rejects.toMatchObject({ code: 'NOT_FOUND' });

  await expect(caller.imps.remove({ name: 'shop/pr-142' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
});

test('#tokens.create fills scope and imps as a summary of the grants, and list and whoami return them', async () => {
  const ctx = await setupTest();

  const made = await ctx.client.tokens.create({
    name: 'ci',
    grants: [{ scope: 'exec', on: { projects: ['shop'] } }],
  });

  const listed = await ctx.client.tokens.list();
  const identity = await ctx.buildClient(made.secret).tokens.whoami();

  expect(listed).toStrictEqual([
    {
      name: 'ci',
      scope: 'exec',
      imps: [],
      grants: [{ scope: 'exec', on: { projects: ['shop'] } }],
      sshKeys: [],
      grantable: [],
      staleGrantable: [],
      imageRefPrefix: null,
      createdAt: expect.any(Date),
    },
  ]);

  expect(identity.grants).toStrictEqual([{ scope: 'exec', on: { projects: ['shop'] } }]);
  expect(identity.imps).toStrictEqual([]);
});

test('#tokens.create summarises a token with one grant on names as the name patterns', async () => {
  const ctx = await setupTest();

  const made = await ctx.client.tokens.create({
    name: 'ci',
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
  });

  expect(made.token).toMatchObject({ scope: 'exec', imps: ['dev-*'] });
});

test('#tokens.create summarises a token with a grant on all as no patterns', async () => {
  const ctx = await setupTest();

  const made = await ctx.client.tokens.create({
    name: 'ci',
    grants: [{ scope: 'exec', on: 'all' }],
  });

  expect(made.token).toMatchObject({ scope: 'exec', imps: null });
});

test('#tokens.create keeps a token from before grants without grants in its answer', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'ci', scope: 'exec', imps: ['dev-*'] });

  expect(Object.keys(made.token)).not.toContain('grants');
});

test.each([
  {
    title: 'grants with a scope',
    input: { name: 'ci', grants: [{ scope: 'exec', on: 'all' }], scope: 'exec' },
    code: 'BAD_REQUEST',
  },
  { title: 'neither grants nor a scope', input: { name: 'ci' }, code: 'BAD_REQUEST' },
  {
    title: 'a self grant',
    input: { name: 'ci', grants: [{ scope: 'exec', on: 'self' }] },
    code: 'BAD_REQUEST',
  },
  {
    title: '33 grants',
    input: {
      name: 'ci',
      grants: Array.from({ length: 33 }, () => ({ scope: 'read', on: 'all' })),
    },
    code: 'BAD_REQUEST',
  },
])('#tokens.create refuses $title', async (row) => {
  const ctx = await setupTest();

  const sending = ctx.sendToImpd(
    new Request('http://impd.test/rpc/tokens/create', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ json: row.input }),
    }),
  );

  const response = await sending;

  expect(response.status).toBe(400);
});

test('#tokens.create refuses grantable on a token whose grants include all imps', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });

  const creating = ctx.client.tokens.create({
    name: 'agent',
    grants: [{ scope: 'manage', on: 'all' }],
    grantable: ['gh'],
  });

  await expect(creating).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('#tokens.create allows grantable on a token that manages one project', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });

  const made = await ctx.client.tokens.create({
    name: 'agent',
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
    grantable: ['gh'],
  });

  expect(made.token.grantable).toStrictEqual(['gh']);
});

test.each([
  {
    title: 'a project',
    on: { projects: ['shop'] },
    left: { 'shop/pr-1': [], 'shop/web': [], 'blog/pr-9': ['gh'], 'dev-a': ['gh'] },
  },
  {
    title: 'a project and a name',
    on: { projects: ['shop'], names: ['pr-*'] },
    left: { 'shop/pr-1': [], 'shop/web': ['gh'], 'blog/pr-9': ['gh'], 'dev-a': ['gh'] },
  },
])(
  '#tokens.update revokes a secret taken off a token whose manage grant is on $title, on its imps only',
  async (row) => {
    const ctx = await setupTest();

    await seedProjectImp(ctx, { name: 'pr-1', project: 'shop' });
    await seedProjectImp(ctx, { name: 'web', project: 'shop' });
    await seedProjectImp(ctx, { name: 'pr-9', project: 'blog' });
    await seedProjectImp(ctx, { name: 'dev-a' });

    await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-119-0' });

    await ctx.client.tokens.create({
      name: 'agent',
      grants: [{ scope: 'manage', on: row.on }],
      grantable: ['gh'],
    });

    for (const imp of Object.keys(row.left)) {
      await ctx.client.grants.add({ name: imp, secret: 'gh' });
    }

    await ctx.client.tokens.update({ name: 'agent', grantable: [] });

    const left: Record<string, readonly string[]> = {};

    for (const imp of Object.keys(row.left)) {
      const secrets = await ctx.client.grants.listNames({ name: imp });

      left[imp] = secrets;
    }

    expect(left).toStrictEqual(row.left);
  },
);

test('#tokens.create hands the store the principal of the caller', async () => {
  const ctx = await setupTest();
  const admin = await ctx.client.tokens.create({ name: 'admin', scope: 'manage' });

  const creating = spyOn(ctx.tokens, 'create');

  onTestFinished(() => {
    creating.mockRestore();
  });

  await ctx.buildClient(admin.secret).tokens.create({ name: 'ci', scope: 'read' });

  expect(creating).toHaveBeenCalledWith(
    expect.objectContaining({ name: 'ci' }),
    expect.objectContaining({
      display: 'admin',
      grants: [{ scope: 'manage', on: 'all' }],
    }),
    { by: expect.any(Function) },
  );
});
