import { expect, onTestFinished, test } from 'bun:test';
import { buildMarkedBinding } from '../test-utils/build-marked-binding';
import { buildUrn } from '../test-utils/build-urn';
import { startTestProvider } from '../test-utils/start-test-provider';
import { buildSecretValue } from '../values';

async function setupTest() {
  const started = await startTestProvider();

  onTestFinished(started.impd.stop);

  await started.provider.configure({ url: started.impd.url });

  return started;
}

test('it returns a property that the caller marked secret from check as secret', async () => {
  const ctx = await setupTest();

  const checked = await ctx.provider.check(
    buildUrn('Secret', 'relay-key'),
    {},
    { name: 'relay-key', value: buildSecretValue('dummy-value'), binding: buildMarkedBinding() },
  );

  expect(checked).toMatchObject({ inputs: { binding: buildMarkedBinding() } });
});

test('it returns a property that the caller marked secret from create as secret', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Secret', 'relay-key'), {
    name: 'relay-key',
    value: buildSecretValue('dummy-value'),
    binding: buildMarkedBinding(),
  });

  expect(created).toMatchObject({ outs: { binding: buildMarkedBinding() } });
});

test('it returns a property that the caller marked secret from update as secret', async () => {
  const ctx = await setupTest();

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
  const ctx = await setupTest();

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
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Secret', 'relay-key'), {
    name: 'relay-key',
    value: buildSecretValue('dummy-value'),
    binding: { preset: 'github' },
  });

  expect(created).toMatchObject({ outs: { binding: { preset: 'github' } } });
});
