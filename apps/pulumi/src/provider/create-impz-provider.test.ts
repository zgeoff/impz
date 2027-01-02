import { expect, onTestFinished, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startTestImpd } from '@impz/testing';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { createTempDir } from '@zgeoff/testing/fs';
import { BINDING_FIXTURES } from '../test-utils/binding-fixtures';
import { buildMarkedBinding } from '../test-utils/build-marked-binding';
import { buildSecretInputs } from '../test-utils/build-secret-inputs';
import { buildUrn } from '../test-utils/build-urn';
import { findOut } from '../test-utils/find-out';
import { buildSecretValue } from '../values';
import { createImpzProvider } from './create-impz-provider';

function setupTest() {
  const provider = createImpzProvider({
    version: '0.0.0-test',
    schema: '{}',
    env: { IMP_TOKEN: TEST_TOKEN },
  });

  const configure = async () => {
    const impd = await startTestImpd();

    onTestFinished(impd.stop);

    await provider.configure({ url: impd.url });
  };

  return { provider, configure };
}

test('it returns a property that the caller marked secret from check as secret', async () => {
  const ctx = setupTest();

  await ctx.configure();

  const checked = await ctx.provider.check(
    buildUrn('Secret', 'relay-key'),
    {},
    { name: 'relay-key', value: buildSecretValue('dummy-value'), binding: buildMarkedBinding() },
  );

  expect(checked).toMatchObject({ inputs: { binding: buildMarkedBinding() } });
});

test('it returns a property that the caller marked secret from create as secret', async () => {
  const ctx = setupTest();

  await ctx.configure();

  const created = await ctx.provider.create(buildUrn('Secret', 'relay-key'), {
    name: 'relay-key',
    value: buildSecretValue('dummy-value'),
    binding: buildMarkedBinding(),
  });

  expect(created).toMatchObject({ outs: { binding: buildMarkedBinding() } });
});

test('it returns a property that the caller marked secret from update as secret', async () => {
  const ctx = setupTest();

  await ctx.configure();

  const inputs = {
    name: 'relay-key',
    value: buildSecretValue('dummy-value'),
    binding: buildMarkedBinding(),
  };

  const created = await ctx.provider.create(buildUrn('Secret', 'relay-key'), inputs);

  const updated = await ctx.provider.update(
    'relay-key',
    buildUrn('Secret', 'relay-key'),
    created.outs,
    { ...inputs, value: buildSecretValue('dummy-other') },
  );

  expect(updated).toMatchObject({ outs: { binding: buildMarkedBinding() } });
});

test('it returns a property that the state holds as secret from read as secret', async () => {
  const ctx = setupTest();

  await ctx.configure();

  const inputs = {
    name: 'relay-key',
    value: buildSecretValue('dummy-value'),
    binding: buildMarkedBinding(),
  };

  const created = await ctx.provider.create(buildUrn('Secret', 'relay-key'), inputs);
  const read = await ctx.provider.read('relay-key', buildUrn('Secret', 'relay-key'), created.outs);

  expect(read).toMatchObject({
    props: { binding: buildMarkedBinding() },
    inputs: { binding: buildMarkedBinding() },
  });
});

test('it leaves a property that the caller did not mark as plain', async () => {
  const ctx = setupTest();

  await ctx.configure();

  const created = await ctx.provider.create(buildUrn('Secret', 'relay-key'), {
    name: 'relay-key',
    value: buildSecretValue('dummy-value'),
    binding: { preset: 'github' },
  });

  expect(created).toMatchObject({ outs: { binding: { preset: 'github' } } });
});

test('it rejects a missing image context without exposing the folder name', async () => {
  const ctx = setupTest();
  const work = createTempDir('impz-image-');
  const context = join(work.path, 'secret-folder-name');

  const checked = await ctx.provider.check(
    buildUrn('Image', 'web'),
    {},
    { name: 'web', source: { build: { context } } },
  );

  expect(checked.failures).toStrictEqual([
    {
      property: 'source.build.context',
      reason: 'the context folder or its Dockerfile cannot be read',
    },
  ]);
});

test('it rejects an existing image context without a Dockerfile', async () => {
  const ctx = setupTest();
  const context = createTempDir('impz-image-').path;

  const checked = await ctx.provider.check(
    buildUrn('Image', 'web'),
    {},
    { name: 'web', source: { build: { context } } },
  );

  expect(checked.failures).toStrictEqual([
    {
      property: 'source.build.context',
      reason: 'the context folder or its Dockerfile cannot be read',
    },
  ]);
});

test('it refuses an image source with both a ref and a valid build', async () => {
  const ctx = setupTest();
  const context = createTempDir('impz-image-').path;

  await writeFile(join(context, 'Dockerfile'), 'FROM scratch\nCOPY hello /hello\n');
  await writeFile(join(context, 'hello'), 'hello\n');

  const checked = await ctx.provider.check(
    buildUrn('Image', 'web'),
    {},
    { name: 'web', source: { ref: 'busybox:1.37', build: { context } } },
  );

  expect(checked.failures).toMatchObject([{ property: 'source' }]);
});

test('it fails check on a rebind of an oauth secret that leaves the value as it was', async () => {
  const ctx = setupTest();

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
  const ctx = setupTest();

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
  const ctx = setupTest();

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
  const ctx = setupTest();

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
  const ctx = setupTest();

  const checked = await ctx.provider.check(
    buildUrn('Secret', 'relay-key'),
    {},
    { name: 'relay-key', value: 'dummy-plain', binding: { preset: 'npm' } },
  );

  expect(findOut(checked.inputs, 'value')).toStrictEqual(buildSecretValue('dummy-plain'));
});

test('it fails check on the older binding forms, which the provider leaves out', async () => {
  const ctx = setupTest();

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
    const ctx = setupTest();

    const checked = await ctx.provider.check(
      buildUrn('Secret', 'relay-key'),
      {},
      { name: 'relay-key', binding },
    );

    expect(checked.failures).toStrictEqual([
      { property, reason: 'must be printable ASCII without spaces' },
    ]);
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
    const ctx = setupTest();

    const checked = await ctx.provider.check(
      buildUrn('Secret', 'relay-key'),
      {},
      { name: 'relay-key', binding },
    );

    expect(checked.failures).toStrictEqual([{ property, reason: 'must be spelled clientId' }]);
  },
);
