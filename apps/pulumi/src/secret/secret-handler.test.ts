import { expect, onTestFinished, test } from 'bun:test';
import { buildMockGithubAppKey } from '@impz/daemon/test-utils';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { createFakeGitHub } from '@zgeoff/testing/github';
import { HttpResponse, http } from 'msw';
import { BINDING_FIXTURES } from '../test-utils/binding-fixtures';
import { buildSecretInputs } from '../test-utils/build-secret-inputs';
import { buildUrn } from '../test-utils/build-urn';
import { findOut } from '../test-utils/find-out';
import { startTestProvider } from '../test-utils/start-test-provider';
import { UNKNOWN, buildSecretValue } from '../values';

async function setupTest() {
  const started = await startTestProvider();

  onTestFinished(started.impd.stop);

  const github = createFakeGitHub();

  network.use(...github.handlers);

  await started.provider.configure({ url: started.impd.url });

  return { ...started, github };
}

test('it creates the secret that the program declares, and keeps its value as a Pulumi secret', async () => {
  const ctx = await setupTest();

  const binding = { preset: 'github' };

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs('dummy-relay-value', binding),
  );

  const secrets = await ctx.impd.client.secrets.list();

  expect(created.id).toBe('relay-key');

  expect(created.outs).toStrictEqual({
    name: 'relay-key',
    value: buildSecretValue('dummy-relay-value'),
    binding,
    ref: { name: 'relay-key', generation: secrets[0]?.generation },
  });

  expect(secrets[0]).toMatchObject({
    name: 'relay-key',
    kind: 'static',
    env: ['GH_TOKEN', 'GITHUB_TOKEN'],
  });
});

test('it fails a create that impd refuses with impd code and message', async () => {
  const ctx = await setupTest();

  const inputs = buildSecretInputs('dummy-relay-value', { preset: 'github' });

  await ctx.provider.create(buildUrn('Secret', 'relay-key'), inputs);

  await expect(ctx.provider.create(buildUrn('Secret', 'relay-key'), inputs)).rejects.toThrow(
    'secrets.add with CONFLICT',
  );
});

test('it rotates the value in place, and keeps the generation and the grants', async () => {
  const ctx = await setupTest();

  const binding = { kind: 'static', rules: BINDING_FIXTURES.staticRules };

  await ctx.impd.seedImage('base');

  await createReadyImp(ctx.impd.client, { name: 'worker', image: 'base' });

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs('dummy-one', binding),
  );

  await ctx.impd.client.grants.add({ name: 'worker', secret: 'relay-key' });

  const updated = await ctx.provider.update(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    created.outs,
    buildSecretInputs('dummy-two', binding),
  );

  const grants = await ctx.impd.client.grants.list({ name: 'worker' });

  const call = ctx.impd.calls.findLast((entry) => entry.procedure === 'secrets/add');

  expect(findOut(updated.outs, 'ref')).toStrictEqual(findOut(created.outs, 'ref'));
  expect(grants.map((grant) => grant.secret)).toStrictEqual(['relay-key']);
  expect(call?.input).toMatchObject({ replace: true, value: 'dummy-two' });
  expect(call?.input).not.toHaveProperty('rebind');
});

test('it rebinds the secret with a new generation, which drops its grants', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('base');

  await createReadyImp(ctx.impd.client, { name: 'worker', image: 'base' });

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs('dummy-one', { kind: 'static', rules: BINDING_FIXTURES.staticRules }),
  );

  await ctx.impd.client.grants.add({ name: 'worker', secret: 'relay-key' });

  const updated = await ctx.provider.update(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    created.outs,
    buildSecretInputs('dummy-one', { kind: 'static', rules: BINDING_FIXTURES.otherRules }),
  );

  const grants = await ctx.impd.client.grants.list({ name: 'worker' });
  const secrets = await ctx.impd.client.secrets.list();

  expect(findOut(updated.outs, 'ref')).toStrictEqual({
    name: 'relay-key',
    generation: secrets[0]?.generation,
  });

  expect(findOut(updated.outs, 'ref')).not.toStrictEqual(findOut(created.outs, 'ref'));
  expect(grants).toStrictEqual([]);
});

test('it rotates in place when only the binding env changes', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs('dummy-one', { kind: 'static', rules: BINDING_FIXTURES.staticRules }),
  );

  const updated = await ctx.provider.update(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    created.outs,
    buildSecretInputs('dummy-one', {
      kind: 'static',
      rules: BINDING_FIXTURES.staticRules,
      env: ['RELAY_TOKEN'],
    }),
  );

  const secrets = await ctx.impd.client.secrets.list();

  expect(findOut(updated.outs, 'ref')).toStrictEqual(findOut(created.outs, 'ref'));
  expect(secrets[0]?.env).toStrictEqual(['RELAY_TOKEN']);
});

test('it fails check on a rebind of an oauth secret that leaves the value as it was', async () => {
  const ctx = await setupTest();

  const olds = buildSecretInputs('dummy-refresh', {
    kind: 'oauth',
    rules: BINDING_FIXTURES.staticRules,
    oauth: BINDING_FIXTURES.oauth,
  });

  const news = buildSecretInputs('dummy-refresh', {
    kind: 'oauth',
    rules: BINDING_FIXTURES.otherRules,
    oauth: BINDING_FIXTURES.oauth,
  });

  const checked = await ctx.provider.check(buildUrn('Secret', 'relay-key'), olds, news);

  expect(checked.failures?.map((failure) => failure.property)).toStrictEqual(['value']);
});

test('it fails check on a move from static to oauth that leaves the value as it was', async () => {
  const ctx = await setupTest();

  const olds = buildSecretInputs('dummy-value', {
    kind: 'static',
    rules: BINDING_FIXTURES.staticRules,
  });

  const news = buildSecretInputs('dummy-value', {
    kind: 'oauth',
    rules: BINDING_FIXTURES.staticRules,
    oauth: BINDING_FIXTURES.oauth,
  });

  const checked = await ctx.provider.check(buildUrn('Secret', 'relay-key'), olds, news);

  expect(checked.failures?.map((failure) => failure.property)).toStrictEqual(['value']);
});

test('it accepts a move from oauth to static when the value changes too', async () => {
  const ctx = await setupTest();

  const olds = buildSecretInputs('dummy-refresh', {
    kind: 'oauth',
    rules: BINDING_FIXTURES.staticRules,
    oauth: BINDING_FIXTURES.oauth,
  });

  const news = buildSecretInputs('dummy-static', {
    kind: 'static',
    rules: BINDING_FIXTURES.staticRules,
  });

  const checked = await ctx.provider.check(buildUrn('Secret', 'relay-key'), olds, news);

  expect(checked.failures).toStrictEqual([]);
});

test('it accepts a rebind of a static secret that keeps its value', async () => {
  const ctx = await setupTest();

  const olds = buildSecretInputs('dummy-value', {
    kind: 'static',
    rules: BINDING_FIXTURES.staticRules,
  });

  const news = buildSecretInputs('dummy-value', {
    kind: 'static',
    rules: BINDING_FIXTURES.otherRules,
  });

  const checked = await ctx.provider.check(buildUrn('Secret', 'relay-key'), olds, news);

  expect(checked.failures).toStrictEqual([]);
});

test('it holds the value of a secret that arrives without its Pulumi marking in state as a secret', async () => {
  const ctx = await setupTest();

  const checked = await ctx.provider.check(
    buildUrn('Secret', 'relay-key'),
    {},
    { name: 'relay-key', value: 'dummy-plain', binding: { preset: 'npm' } },
  );

  expect(findOut(checked.inputs, 'value')).toStrictEqual(buildSecretValue('dummy-plain'));
});

test('it fails check on the older binding forms, which the provider leaves out', async () => {
  const ctx = await setupTest();

  const checked = await ctx.provider.check(
    buildUrn('Secret', 'relay-key'),
    {},
    { name: 'relay-key', value: 'dummy-plain', binding: { kind: 'github' } },
  );

  expect(checked.failures?.map((failure) => failure.property)).toStrictEqual(['binding']);
});

test.each([
  [
    'an oauth',
    {
      kind: 'oauth',
      rules: BINDING_FIXTURES.npmRules,
      oauth: { ...BINDING_FIXTURES.oauth, clientId: 'has space' },
    },
    'binding.oauth.clientId',
  ],
  [
    'a github-app',
    { kind: 'github-app', githubApp: { clientId: 'has space' } },
    'binding.githubApp.clientId',
  ],
])(
  'it fails check on a bad client ID of %s binding by the name that the program gives it',
  async (_name, binding, property) => {
    const ctx = await setupTest();

    const checked = await ctx.provider.check(
      buildUrn('Secret', 'relay-key'),
      {},
      { name: 'relay-key', binding },
    );

    expect(checked.failures?.map((failure) => failure.property)).toStrictEqual([property]);
  },
);

test.each([
  [
    'an oauth',
    {
      kind: 'oauth',
      rules: BINDING_FIXTURES.npmRules,
      oauth: { tokenUrl: 'https://auth.example.com/token', clientID: 'relay-client' },
    },
    'binding.oauth.clientId',
  ],
  [
    'a github-app',
    { kind: 'github-app', githubApp: { clientID: 'Iv1.fakeclient' } },
    'binding.githubApp.clientId',
  ],
])(
  'it fails check on %s binding that spells the client ID as the API does',
  async (_name, binding, property) => {
    const ctx = await setupTest();

    const checked = await ctx.provider.check(
      buildUrn('Secret', 'relay-key'),
      {},
      { name: 'relay-key', binding },
    );

    expect(checked.failures).toStrictEqual([{ property, reason: 'must be spelled clientId' }]);
  },
);

test('it reads a secret that pulumi import adopts, with no value and its expanded binding', async () => {
  const ctx = await setupTest();

  await ctx.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-one',
    kind: 'static' as const,
    rules: BINDING_FIXTURES.staticRules,
  });

  const secrets = await ctx.impd.client.secrets.list();
  const read = await ctx.provider.read('relay-key', buildUrn('Secret', 'relay-key'), {});

  expect(read.props).toStrictEqual({
    name: 'relay-key',
    binding: { kind: 'static', rules: BINDING_FIXTURES.staticRules, env: [] },
    ref: { name: 'relay-key', generation: secrets[0]?.generation },
  });
});

test('it changes only the value on the first update after an import', async () => {
  const ctx = await setupTest();

  const binding = { kind: 'static', rules: BINDING_FIXTURES.staticRules } as const;

  await ctx.impd.client.secrets.add({ name: 'relay-key', value: 'dummy-one', ...binding });

  const read = await ctx.provider.read('relay-key', buildUrn('Secret', 'relay-key'), {});

  const inputs = buildSecretInputs('dummy-one', binding);

  const diff = await ctx.provider.diff(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    read.props,
    inputs,
  );

  const updated = await ctx.provider.update(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    read.props,
    inputs,
  );

  const after = await ctx.impd.client.secrets.list();

  expect(diff).toStrictEqual({ changes: true, replaces: [], deleteBeforeReplace: true });

  expect(findOut(updated.outs, 'ref')).toStrictEqual({
    name: 'relay-key',
    generation: after[0]?.generation,
  });

  expect(findOut(read.props, 'ref')).toStrictEqual(findOut(updated.outs, 'ref'));
});

test('it reads the value from state and never a change of the value', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs('dummy-one', { preset: 'npm' }),
  );

  await ctx.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-other',
    preset: 'npm',
    replace: true,
  });

  const read = await ctx.provider.read('relay-key', buildUrn('Secret', 'relay-key'), created.outs);

  expect(read.props).toStrictEqual(created.outs);
});

test('it reads a secret that someone rebound outside pulumi with its new generation and binding', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs('dummy-one', { preset: 'npm' }),
  );

  await ctx.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-one',
    kind: 'static' as const,
    rules: BINDING_FIXTURES.otherRules,
    replace: true,
    rebind: true,
  });

  const read = await ctx.provider.read('relay-key', buildUrn('Secret', 'relay-key'), created.outs);
  const secrets = await ctx.impd.client.secrets.list();

  expect(read.props).toMatchObject({
    binding: { kind: 'static', rules: BINDING_FIXTURES.otherRules },
    ref: { name: 'relay-key', generation: secrets[0]?.generation },
  });
});

test('it plans an update for a secret that someone recreated outside pulumi with the same binding and value', async () => {
  const ctx = await setupTest();

  const inputs = buildSecretInputs('dummy-one', { preset: 'npm' });

  const created = await ctx.provider.create(buildUrn('Secret', 'relay-key'), inputs);

  await ctx.impd.client.secrets.remove({ name: 'relay-key' });
  await ctx.impd.client.secrets.add({ name: 'relay-key', value: 'dummy-one', preset: 'npm' });

  const read = await ctx.provider.read('relay-key', buildUrn('Secret', 'relay-key'), created.outs);

  const diff = await ctx.provider.diff(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    read.props,
    inputs,
  );

  expect(diff.changes).toBe(true);
});

test('it reports a secret that was deleted outside pulumi as gone', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs('dummy-one', { preset: 'npm' }),
  );

  await ctx.impd.client.secrets.remove({ name: 'relay-key' });

  const read = await ctx.provider.read('relay-key', buildUrn('Secret', 'relay-key'), created.outs);

  expect(read.id).toBe('');
});

test('it diffs a program that matches state as unchanged, whichever way it writes the binding', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs('dummy-one', { preset: 'npm' }),
  );

  const expanded = await ctx.provider.diff(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    created.outs,
    buildSecretInputs('dummy-one', {
      kind: 'static',
      rules: [{ host: 'registry.npmjs.org', header: 'authorization', scheme: 'bearer' }],
      env: ['NPM_TOKEN'],
    }),
  );

  expect(expanded.changes).toBe(false);
});

test('it diffs a new value as an update, and a new name as a replacement', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs('dummy-one', { preset: 'npm' }),
  );

  const rotated = await ctx.provider.diff(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    created.outs,
    buildSecretInputs('dummy-two', { preset: 'npm' }),
  );

  const renamed = await ctx.provider.diff(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    created.outs,
    {
      ...buildSecretInputs('dummy-one', { preset: 'npm' }),
      name: 'build-key',
    },
  );

  expect(rotated).toStrictEqual({ changes: true, replaces: [], deleteBeforeReplace: true });
  expect(renamed.replaces).toStrictEqual(['name']);
});

test('it returns an unknown generation from a preview of a rebind', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs('dummy-one', { preset: 'npm' }),
  );

  const before = ctx.impd.calls.length;

  const preview = await ctx.provider.update(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    created.outs,
    buildSecretInputs('dummy-one', { preset: 'github' }),
    true,
  );

  expect(findOut(preview.outs, 'ref')).toStrictEqual({ name: 'relay-key', generation: UNKNOWN });
  expect(ctx.impd.calls.length).toBe(before);
});

test('it keeps the generation in a preview of a rotation', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs('dummy-one', { preset: 'npm' }),
  );

  const preview = await ctx.provider.update(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    created.outs,
    buildSecretInputs('dummy-two', { preset: 'npm' }),
    true,
  );

  expect(findOut(preview.outs, 'ref')).toStrictEqual(findOut(created.outs, 'ref'));
});

test('it calls no procedure in a preview of a create', async () => {
  const ctx = await setupTest();

  const before = ctx.impd.calls.length;

  const preview = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs('dummy-one', { preset: 'npm' }),
    true,
  );

  expect(findOut(preview.outs, 'ref')).toBe(UNKNOWN);
  expect(ctx.impd.calls.length).toBe(before);
});

test('it deletes the secret, and succeeds when it is already gone', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs('dummy-one', { preset: 'npm' }),
  );

  await ctx.provider.delete('relay-key', buildUrn('Secret', 'relay-key'), created.outs);

  const secrets = await ctx.impd.client.secrets.list();

  expect(secrets).toStrictEqual([]);

  await expect(
    ctx.provider.delete('relay-key', buildUrn('Secret', 'relay-key'), created.outs),
  ).resolves.toBeUndefined();
});

test('it creates an oauth secret and sets the ready status that impd reports', async () => {
  const ctx = await setupTest();

  network.use(
    http.post(BINDING_FIXTURES.oauth.tokenUrl, () =>
      HttpResponse.json({ access_token: 'dummy-access', expires_in: 3600 }),
    ),
  );

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs('dummy-refresh', {
      kind: 'oauth',
      rules: BINDING_FIXTURES.staticRules,
      oauth: BINDING_FIXTURES.oauth,
    }),
  );

  expect(findOut(created.outs, 'status')).toBe('ready');
});

test('it creates an oauth secret that impd cannot refresh, and sets its needs_login status', async () => {
  const ctx = await setupTest();

  network.use(
    http.post(BINDING_FIXTURES.oauth.tokenUrl, () =>
      HttpResponse.json({ error: 'invalid_grant' }, { status: 400 }),
    ),
  );

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs('dummy-refresh', {
      kind: 'oauth',
      rules: BINDING_FIXTURES.staticRules,
      oauth: BINDING_FIXTURES.oauth,
    }),
  );

  expect(findOut(created.outs, 'status')).toBe('needs_login');
});

test('it keeps the secret value and the token out of the error when impd refuses a create', async () => {
  const ctx = await setupTest();

  const inputs = buildSecretInputs('dummy-leaked-value', { preset: 'github' });

  await ctx.provider.create(buildUrn('Secret', 'relay-key'), inputs);

  const error = await ctx.provider
    .create(buildUrn('Secret', 'relay-key'), inputs)
    .catch((error_: unknown) => error_);

  expect(error).toBeInstanceOf(Error);
  expect(String(error)).not.toContain('dummy-leaked-value');
  expect(String(error)).not.toContain(ctx.token);
});

test('it keeps the secret value out of a check failure', async () => {
  const ctx = await setupTest();

  const checked = await ctx.provider.check(
    buildUrn('Secret', 'relay-key'),
    {},
    buildSecretInputs('dummy-leaked-value', { kind: 'bogus' }),
  );

  expect(checked.failures?.length).toBeGreaterThan(0);
  expect(JSON.stringify(checked.failures)).not.toContain('dummy-leaked-value');
});

test('it passes check on the state that read returned for an adopted secret, which has no value', async () => {
  const ctx = await setupTest();

  await ctx.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-relay-value',
    preset: 'github',
  });

  const read = await ctx.provider.read('relay-key', buildUrn('Secret', 'relay-key'), {});
  const checked = await ctx.provider.check(buildUrn('Secret', 'relay-key'), {}, read.inputs ?? {});

  expect(checked.failures).toStrictEqual([]);
});

test('it refuses a create with no value', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.provider.create(buildUrn('Secret', 'relay-key'), {
      name: 'relay-key',
      binding: { preset: 'github' },
    }),
  ).rejects.toThrow('needs its value');
});

test('it writes the value of the program on the first update after an import', async () => {
  const ctx = await setupTest();

  await ctx.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-relay-value',
    preset: 'github',
  });

  const read = await ctx.provider.read('relay-key', buildUrn('Secret', 'relay-key'), {});

  const inputs = buildSecretInputs('dummy-relay-value', { preset: 'github' });

  const diff = await ctx.provider.diff(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    read.props,
    inputs,
  );

  await ctx.provider.update('relay-key', buildUrn('Secret', 'relay-key'), read.props, inputs);

  const call = ctx.impd.calls.findLast((entry) => entry.procedure === 'secrets/add');

  expect(diff.changes).toBe(true);
  expect(call?.input).toMatchObject({ value: 'dummy-relay-value', replace: true });
});

test('it reports a change for an oauth secret that needs a login', async () => {
  const ctx = await setupTest();

  network.use(
    http.post(BINDING_FIXTURES.oauth.tokenUrl, () =>
      HttpResponse.json({ error: 'invalid_grant' }, { status: 400 }),
    ),
  );

  const inputs = buildSecretInputs('dummy-refresh', {
    kind: 'oauth',
    rules: BINDING_FIXTURES.staticRules,
    oauth: BINDING_FIXTURES.oauth,
  });

  const created = await ctx.provider.create(buildUrn('Secret', 'relay-key'), inputs);

  const diff = await ctx.provider.diff(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    created.outs,
    inputs,
  );

  expect(diff.changes).toBe(true);
});

test('it reports no change for an oauth secret that is ready', async () => {
  const ctx = await setupTest();

  network.use(
    http.post(BINDING_FIXTURES.oauth.tokenUrl, () =>
      HttpResponse.json({ access_token: 'dummy-access', expires_in: 3600 }),
    ),
  );

  const inputs = buildSecretInputs('dummy-refresh', {
    kind: 'oauth',
    rules: BINDING_FIXTURES.staticRules,
    oauth: BINDING_FIXTURES.oauth,
  });

  const created = await ctx.provider.create(buildUrn('Secret', 'relay-key'), inputs);

  const diff = await ctx.provider.diff(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    created.outs,
    inputs,
  );

  expect(diff.changes).toBe(false);
});

test('it creates a github-app secret, sets the ready status and keeps the key as a Pulumi secret', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const binding = {
    kind: 'github-app',
    githubApp: { clientId: 'Iv1.fakeclient' },
  };

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs(app.privateKey, binding),
  );

  const secrets = await ctx.impd.client.secrets.list();

  expect(findOut(created.outs, 'status')).toBe('ready');
  expect(findOut(created.outs, 'binding')).toStrictEqual(binding);
  expect(findOut(created.outs, 'value')).toStrictEqual(buildSecretValue(app.privateKey));
  expect(secrets[0]).toMatchObject({ name: 'relay-key', kind: 'github-app' });

  expect(ctx.github.requests.map((request) => `${request.method} ${request.path}`)).toStrictEqual([
    'GET /app',
  ]);
});

test('it reads a github-app secret whose state holds an old installation without it', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const binding = {
    kind: 'github-app',
    githubApp: { clientId: 'Iv1.fakeclient' },
  };

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs(app.privateKey, binding),
  );

  const olds = {
    name: 'relay-key',
    value: buildSecretValue(app.privateKey),
    ref: findOut(created.outs, 'ref'),
    binding: {
      kind: 'github-app',
      githubApp: { clientId: 'Iv1.fakeclient', installationId: '81' },
    },
  };

  const read = await ctx.provider.read('relay-key', buildUrn('Secret', 'relay-key'), olds);

  expect(read).toStrictEqual({
    id: 'relay-key',
    inputs: { name: 'relay-key', binding, value: buildSecretValue(app.privateKey) },
    props: {
      name: 'relay-key',
      binding,
      value: buildSecretValue(app.privateKey),
      ref: findOut(created.outs, 'ref'),
      status: 'ready',
    },
  });
});

test('it diffs a github-app secret whose old inputs hold an installation as unchanged', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const binding = {
    kind: 'github-app',
    githubApp: { clientId: 'Iv1.fakeclient' },
  };

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs(app.privateKey, binding),
  );

  const olds = {
    name: 'relay-key',
    value: buildSecretValue(app.privateKey),
    ref: findOut(created.outs, 'ref'),
    binding,
  };

  const diffed = await ctx.provider.diff(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    olds,
    buildSecretInputs(app.privateKey, {
      kind: 'github-app',
      githubApp: { clientId: 'Iv1.fakeclient', installationId: '81' },
    }),
  );

  expect(diffed).toStrictEqual({ changes: false, replaces: [], deleteBeforeReplace: true });
});

test('it diffs a github-app secret whose state holds an old installation as unchanged', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const binding = {
    kind: 'github-app',
    githubApp: { clientId: 'Iv1.fakeclient' },
  };

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs(app.privateKey, binding),
  );

  const olds = {
    name: 'relay-key',
    value: buildSecretValue(app.privateKey),
    ref: findOut(created.outs, 'ref'),
    binding: {
      kind: 'github-app',
      githubApp: { clientId: 'Iv1.fakeclient', installationId: '81' },
    },
  };

  const diffed = await ctx.provider.diff(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    olds,
    buildSecretInputs(app.privateKey, binding),
  );

  expect(diffed).toStrictEqual({ changes: false, replaces: [], deleteBeforeReplace: true });
});

test('it rotates a github-app key in place and rebinds on a change of the App', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });
  const other = ctx.github.apps.seed({ clientID: 'Iv1.otherclient' });

  const binding = {
    kind: 'github-app',
    githubApp: { clientId: 'Iv1.fakeclient' },
  };

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs(app.privateKey, binding),
  );

  const rotatedKey = buildMockGithubAppKey().privateKeyPem;

  ctx.github.apps.update(app.id, { privateKey: rotatedKey });

  const rotated = await ctx.provider.update(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    created.outs,
    buildSecretInputs(rotatedKey, binding),
  );

  expect(findOut(rotated.outs, 'ref')).toStrictEqual(findOut(created.outs, 'ref'));

  const rebound = await ctx.provider.update(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    rotated.outs,
    buildSecretInputs(other.privateKey, {
      kind: 'github-app',
      githubApp: { clientId: 'Iv1.otherclient' },
    }),
  );

  expect(findOut(rebound.outs, 'ref')).not.toStrictEqual(findOut(created.outs, 'ref'));

  expect(ctx.github.requests.map((request) => `${request.method} ${request.path}`)).toStrictEqual([
    'GET /app',
    'GET /app',
    'GET /app',
  ]);
});

test('it sets a github-app secret’s permissions, reads them back, and rebinds the secret on a change of them', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const binding = {
    kind: 'github-app',
    githubApp: {
      clientId: 'Iv1.fakeclient',
      permissions: { contents: 'read' },
    },
  };

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs(app.privateKey, binding),
  );

  const read = await ctx.provider.read('relay-key', buildUrn('Secret', 'relay-key'), created.outs);

  const widened = buildSecretInputs(app.privateKey, {
    ...binding,
    githubApp: { ...binding.githubApp, permissions: { contents: 'write' } },
  });

  const diff = await ctx.provider.diff(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    created.outs,
    widened,
  );

  const rebound = await ctx.provider.update(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    created.outs,
    widened,
  );

  const listed = await ctx.impd.client.secrets.list();

  expect(listed).toMatchObject([{ githubApp: { permissions: { contents: 'write' } } }]);
  expect(findOut(read.props ?? {}, 'binding')).toStrictEqual(binding);
  expect(diff.changes).toBe(true);
  expect(findOut(rebound.outs, 'ref')).not.toStrictEqual(findOut(created.outs, 'ref'));
});

test('it shows no change for a github-app secret with permissions that was read back', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const inputs = buildSecretInputs(app.privateKey, {
    kind: 'github-app',
    githubApp: {
      clientId: 'Iv1.fakeclient',
      permissions: { contents: 'read', issues: 'write' },
    },
  });

  const created = await ctx.provider.create(buildUrn('Secret', 'relay-key'), inputs);
  const read = await ctx.provider.read('relay-key', buildUrn('Secret', 'relay-key'), created.outs);

  const diff = await ctx.provider.diff(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    read.props ?? {},
    inputs,
  );

  expect(diff.changes).toBe(false);
});

test('it reads a github-app secret back with its binding, so a plan shows no change', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const binding = {
    kind: 'github-app',
    githubApp: { clientId: 'Iv1.fakeclient' },
  };

  const created = await ctx.provider.create(
    buildUrn('Secret', 'relay-key'),
    buildSecretInputs(app.privateKey, binding),
  );

  const read = await ctx.provider.read('relay-key', buildUrn('Secret', 'relay-key'), created.outs);

  expect(findOut(read.props ?? {}, 'binding')).toStrictEqual(binding);
  expect(findOut(read.props ?? {}, 'status')).toBe('ready');
});

test('it accepts a PEM as the value of a github-app binding and refuses it on any other', async () => {
  const ctx = await setupTest();

  const key = buildMockGithubAppKey();

  const accepted = await ctx.provider.check(
    buildUrn('Secret', 'relay-key'),
    {},
    buildSecretInputs(key.privateKeyPem, {
      kind: 'github-app',
      githubApp: { clientId: 'Iv1.fakeclient' },
    }),
  );

  const refused = await ctx.provider.check(
    buildUrn('Secret', 'relay-key'),
    {},
    buildSecretInputs(key.privateKeyPem, { preset: 'github' }),
  );

  expect(accepted.failures ?? []).toStrictEqual([]);
  expect(refused.failures?.map((failure) => failure.property)).toStrictEqual(['value']);
  expect(JSON.stringify(refused.failures)).not.toContain('PRIVATE KEY');
});

test('it refuses a github-app value that is not a PEM private key, before any apply', async () => {
  const ctx = await setupTest();

  const refused = await ctx.provider.check(
    buildUrn('Secret', 'relay-key'),
    {},
    buildSecretInputs('plain-string', {
      kind: 'github-app',
      githubApp: { clientId: 'Iv1.fakeclient' },
    }),
  );

  expect(refused.failures?.map((failure) => failure.property)).toStrictEqual(['value']);
});
