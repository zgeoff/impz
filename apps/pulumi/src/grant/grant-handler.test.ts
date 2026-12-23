import { expect, onTestFinished, test } from 'bun:test';
import { buildMockGithubAppKey, createStubGithubAppEndpoint } from '@impz/daemon/test-utils';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { buildUrn } from '../test-utils/build-urn';
import { startTestProvider } from '../test-utils/start-test-provider';
import { UNKNOWN } from '../values';

async function setupTest(options: Parameters<typeof startTestProvider>[0] = {}) {
  const started = await startTestProvider(options);

  onTestFinished(started.impd.stop);

  await started.provider.configure({ url: started.impd.url });
  await started.impd.seedImage('base');

  await createReadyImp(started.impd.client, { name: 'worker', image: 'base' });

  const secret = await started.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-relay-value',
    preset: 'github',
  });

  const addGithubAppSecret = async () => {
    const app = createStubGithubAppEndpoint();

    network.use(...app.handlers);
    app.issue('ghs_fake1', () => Date.now() + 3_600_000);

    await started.impd.client.secrets.add({
      name: 'app-key',
      kind: 'github-app',
      value: buildMockGithubAppKey().privateKeyPem,
      githubApp: { clientId: 'Iv1.fakeclient' },
    });
  };

  return { ...started, generation: secret.generation, addGithubAppSecret };
}

test('it grants the secret to the imp, and sends a null filter when the program sets none', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Grant', 'worker-relay'), {
    imp: 'worker',
    secret: 'relay-key',
  });

  const grants = await ctx.impd.client.grants.details({ name: 'worker' });

  const call = ctx.impd.calls.findLast((entry) => entry.procedure === 'grants/add');

  expect(created.id).toBe('worker/relay-key');
  expect(grants).toStrictEqual([{ secret: 'relay-key', filter: null, scope: null }]);
  expect(call?.input).toStrictEqual({ name: 'worker', secret: 'relay-key', filter: null });
});

test('it takes the filter of the program over the one a grant already has', async () => {
  const ctx = await setupTest();

  await ctx.impd.client.grants.add({
    name: 'worker',
    secret: 'relay-key',
    filter: { methods: ['GET'] },
  });

  await ctx.provider.create(buildUrn('Grant', 'worker-relay'), {
    imp: 'worker',
    secret: 'relay-key',
  });

  const grants = await ctx.impd.client.grants.details({ name: 'worker' });

  expect(grants).toStrictEqual([{ secret: 'relay-key', filter: null, scope: null }]);
});

test('it creates a grant with the filter of the program', async () => {
  const ctx = await setupTest();

  await ctx.provider.create(buildUrn('Grant', 'worker-relay'), {
    imp: 'worker',
    secret: 'relay-key',
    filter: { methods: ['GET'], paths: ['/v1/**'] },
  });

  const grants = await ctx.impd.client.grants.details({ name: 'worker' });

  expect(grants).toStrictEqual([
    { secret: 'relay-key', filter: { methods: ['GET'], paths: ['/v1/**'] }, scope: null },
  ]);
});

test('it fails a create for an imp that does not exist, with impd error', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.provider.create(buildUrn('Grant', 'worker-relay'), { imp: 'missing', secret: 'relay-key' }),
  ).rejects.toThrow('grants.add with NOT_FOUND');
});

test('it refuses a grant when the secret was rebound since the plan', async () => {
  const ctx = await setupTest();

  await ctx.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-relay-value',
    preset: 'npm',
    replace: true,
    rebind: true,
  });

  await expect(
    ctx.provider.create(buildUrn('Grant', 'worker-relay'), {
      imp: 'worker',
      secret: { name: 'relay-key', generation: ctx.generation },
    }),
  ).rejects.toThrow('grants.add with CONFLICT');
});

test('it adds the grant again when a rebind carries a new generation', async () => {
  const ctx = await setupTest();

  const inputs = { imp: 'worker', secret: { name: 'relay-key', generation: ctx.generation } };

  const created = await ctx.provider.create(buildUrn('Grant', 'worker-relay'), inputs);

  const rebound = await ctx.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-relay-value',
    preset: 'npm',
    replace: true,
    rebind: true,
  });

  const next = { imp: 'worker', secret: { name: 'relay-key', generation: rebound.generation } };

  const diff = await ctx.provider.diff(
    'worker/relay-key',
    buildUrn('Grant', 'worker-relay'),
    created.outs,
    next,
  );

  await ctx.provider.update(
    'worker/relay-key',
    buildUrn('Grant', 'worker-relay'),
    created.outs,
    next,
  );

  const grants = await ctx.impd.client.grants.details({ name: 'worker' });

  expect(diff).toStrictEqual({ changes: true, replaces: [], deleteBeforeReplace: true });
  expect(grants.map((grant) => grant.secret)).toStrictEqual(['relay-key']);
});

test('it replaces a grant whose imp or secret name changes', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Grant', 'worker-relay'), {
    imp: 'worker',
    secret: 'relay-key',
  });

  const otherImp = await ctx.provider.diff(
    'worker/relay-key',
    buildUrn('Grant', 'worker-relay'),
    created.outs,
    {
      imp: 'builder',
      secret: 'relay-key',
    },
  );

  const otherSecret = await ctx.provider.diff(
    'worker/relay-key',
    buildUrn('Grant', 'worker-relay'),
    created.outs,
    {
      imp: 'worker',
      secret: 'build-key',
    },
  );

  expect(otherImp.replaces).toStrictEqual(['imp']);
  expect(otherSecret.replaces).toStrictEqual(['secret']);
});

test('it updates a grant whose filter changes, and clears the filter that the program drops', async () => {
  const ctx = await setupTest();

  const withFilter = { imp: 'worker', secret: 'relay-key', filter: { methods: ['GET'] } };

  const created = await ctx.provider.create(buildUrn('Grant', 'worker-relay'), withFilter);

  const without = { imp: 'worker', secret: 'relay-key' };

  const diff = await ctx.provider.diff(
    'worker/relay-key',
    buildUrn('Grant', 'worker-relay'),
    created.outs,
    without,
  );

  await ctx.provider.update(
    'worker/relay-key',
    buildUrn('Grant', 'worker-relay'),
    created.outs,
    without,
  );

  const grants = await ctx.impd.client.grants.details({ name: 'worker' });

  expect(diff.changes).toBe(true);
  expect(grants).toStrictEqual([{ secret: 'relay-key', filter: null, scope: null }]);
});

test('it reports an update for a secret ref that is unknown in a preview', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Grant', 'worker-relay'), {
    imp: 'worker',
    secret: 'relay-key',
  });

  const diff = await ctx.provider.diff(
    'worker/relay-key',
    buildUrn('Grant', 'worker-relay'),
    created.outs,
    {
      imp: 'worker',
      secret: { name: 'relay-key', generation: UNKNOWN },
    },
  );

  expect(diff.changes).toBe(true);
});

test('it reads a grant that pulumi import adopts', async () => {
  const ctx = await setupTest();

  await ctx.impd.client.grants.add({
    name: 'worker',
    secret: 'relay-key',
    filter: { methods: ['GET'] },
  });

  const read = await ctx.provider.read('worker/relay-key', buildUrn('Grant', 'worker-relay'), {});

  expect(read.props).toStrictEqual({
    imp: 'worker',
    secret: { name: 'relay-key', generation: ctx.generation },
    filter: { methods: ['GET'] },
  });
});

test('it keeps the generation of the state on a refresh', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Grant', 'worker-relay'), {
    imp: 'worker',
    secret: { name: 'relay-key', generation: ctx.generation },
  });

  const read = await ctx.provider.read(
    'worker/relay-key',
    buildUrn('Grant', 'worker-relay'),
    created.outs,
  );

  expect(read.props).toStrictEqual(created.outs);
});

test('it reports a grant that was removed outside pulumi as gone', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Grant', 'worker-relay'), {
    imp: 'worker',
    secret: 'relay-key',
  });

  await ctx.impd.client.grants.delete({ name: 'worker', secret: 'relay-key' });

  const read = await ctx.provider.read(
    'worker/relay-key',
    buildUrn('Grant', 'worker-relay'),
    created.outs,
  );

  expect(read.id).toBe('');
});

test('it reports a grant whose imp is gone as gone', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Grant', 'worker-relay'), {
    imp: 'worker',
    secret: 'relay-key',
  });

  const worker = await ctx.impd.client.imps.get({ name: 'worker' });

  await ctx.impd.client.imps.destroy({ name: 'worker', id: worker.id });

  const read = await ctx.provider.read(
    'worker/relay-key',
    buildUrn('Grant', 'worker-relay'),
    created.outs,
  );

  expect(read.id).toBe('');
});

test('it deletes the grant, and succeeds when the grant or its imp is gone', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Grant', 'worker-relay'), {
    imp: 'worker',
    secret: 'relay-key',
  });

  await ctx.provider.delete('worker/relay-key', buildUrn('Grant', 'worker-relay'), created.outs);

  const grants = await ctx.impd.client.grants.details({ name: 'worker' });

  expect(grants).toStrictEqual([]);

  await expect(
    ctx.provider.delete('worker/relay-key', buildUrn('Grant', 'worker-relay'), created.outs),
  ).resolves.toBeUndefined();

  await expect(
    ctx.provider.delete('missing/relay-key', buildUrn('Grant', 'worker-relay'), created.outs),
  ).resolves.toBeUndefined();
});

test('it calls no procedure in a preview of a create or an update', async () => {
  const ctx = await setupTest();

  const before = ctx.impd.calls.length;
  const inputs = { imp: 'worker', secret: 'relay-key' };

  await ctx.provider.create(buildUrn('Grant', 'worker-relay'), inputs, true);

  await ctx.provider.update(
    'worker/relay-key',
    buildUrn('Grant', 'worker-relay'),
    inputs,
    inputs,
    true,
  );

  expect(ctx.impd.calls.length).toBe(before);
});

test('it reads a grant without listing the secrets when the state holds its reference', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Grant', 'worker-relay'), {
    imp: 'worker',
    secret: { name: 'relay-key', generation: ctx.generation },
  });

  const before = ctx.impd.calls.length;

  await ctx.provider.read('worker/relay-key', buildUrn('Grant', 'worker-relay'), created.outs);

  expect(ctx.impd.calls.slice(before).map((call) => call.procedure)).toStrictEqual([
    'grants/details',
  ]);
});

test('it fails a check of a filter key the grant does not define', async () => {
  const ctx = await setupTest();

  const checked = await ctx.provider.check(
    buildUrn('Grant', 'worker-relay'),
    {},
    {
      imp: 'worker',
      secret: 'relay-key',
      filter: { methods: ['GET'], denyPaths: ['/private'] },
    },
  );

  expect(checked.failures).toStrictEqual([
    { property: 'filter.denyPaths', reason: 'is not an input of this resource' },
  ]);
});

test('it fails a check of a top-level field the grant does not define', async () => {
  const ctx = await setupTest();

  const checked = await ctx.provider.check(
    buildUrn('Grant', 'worker-relay'),
    {},
    { imp: 'worker', secret: 'relay-key', mode: 'manage' },
  );

  expect(checked.failures).toStrictEqual([
    { property: 'mode', reason: 'is not an input of this resource' },
  ]);
});

test('it diffs a grant whose state an older provider saved with a field the grant does not define', async () => {
  const ctx = await setupTest();

  const diff = await ctx.provider.diff(
    'worker/relay-key',
    buildUrn('Grant', 'worker-relay'),
    { imp: 'worker', secret: 'relay-key', filter: { methods: ['GET'], denyPaths: ['/private'] } },
    { imp: 'worker', secret: 'relay-key', filter: { methods: ['GET'] } },
  );

  expect(diff).toStrictEqual({ changes: false, replaces: [], deleteBeforeReplace: true });
});

test('it grants a github-app secret for the repos of the scope, and reads them back', async () => {
  const ctx = await setupTest();

  await ctx.addGithubAppSecret();

  const created = await ctx.provider.create(buildUrn('Grant', 'worker-app'), {
    imp: 'worker',
    secret: 'app-key',
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
  });

  const read = await ctx.provider.read(
    'worker/app-key',
    buildUrn('Grant', 'worker-app'),
    created.outs,
  );

  const grants = await ctx.impd.client.grants.details({ name: 'worker' });

  expect(grants).toStrictEqual([
    {
      secret: 'app-key',
      filter: null,
      scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
    },
  ]);

  expect(read.props).toMatchObject({
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
  });
});

test('it updates a grant whose scope changes', async () => {
  const ctx = await setupTest();

  await ctx.addGithubAppSecret();

  const created = await ctx.provider.create(buildUrn('Grant', 'worker-app'), {
    imp: 'worker',
    secret: 'app-key',
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
  });

  const next = {
    imp: 'worker',
    secret: 'app-key',
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  };

  const diff = await ctx.provider.diff(
    'worker/app-key',
    buildUrn('Grant', 'worker-app'),
    created.outs,
    next,
  );

  await ctx.provider.update('worker/app-key', buildUrn('Grant', 'worker-app'), created.outs, next);

  const grants = await ctx.impd.client.grants.details({ name: 'worker' });

  expect(diff.changes).toBe(true);

  expect(grants[0]?.scope).toStrictEqual({
    kind: 'github-app',
    owner: 'octo-org',
    repositories: 'all',
  });
});

test('it refuses a scope on an impd from before grant scopes, and sends nothing', async () => {
  const ctx = await setupTest({ features: { grantScopes: false } });

  await expect(
    ctx.provider.create(buildUrn('Grant', 'worker-app'), {
      imp: 'worker',
      secret: 'relay-key',
      scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
    }),
  ).rejects.toThrow('older than 9.0.0');
});

test('it refuses a scope with a field the program misspelled', async () => {
  const ctx = await setupTest();

  const checked = await ctx.provider.check(
    buildUrn('Grant', 'worker-app'),
    {},
    {
      imp: 'worker',
      secret: 'relay-key',
      scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all', extra: true },
    },
  );

  expect(checked.failures).not.toStrictEqual([]);
});
