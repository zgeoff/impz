import { expect, onTestFinished, test } from 'bun:test';
import { startTestProvider } from '../test-utils/start-test-provider';
import { UNKNOWN, buildSecretValue } from '../values';
import { configureImpd } from './configure-impd';

async function setupTest(options: Parameters<typeof startTestProvider>[0] = {}) {
  const started = await startTestProvider(options);

  onTestFinished(started.impd.stop);

  return started;
}

test('it reaches impd at the url and token of the provider config, ahead of the environment', async () => {
  const ctx = await setupTest();

  const env = { IMP_TOKEN: 'wrong-token' };

  const client = await configureImpd(
    { url: ctx.impd.url, token: buildSecretValue(ctx.token) },
    env,
  );

  const authorizations = new Set(ctx.impd.calls.map((call) => call.authorization));

  expect(client).not.toBeNull();
  expect(authorizations).toStrictEqual(new Set([`Bearer ${ctx.token}`]));
});

test('it falls back to IMP_TOKEN for a token the config leaves out', async () => {
  const ctx = await setupTest();
  const client = await configureImpd({ url: ctx.impd.url }, { IMP_TOKEN: ctx.token });

  expect(client).not.toBeNull();
});

test('it refuses a provider with no url, whatever IMP_URL holds', async () => {
  const ctx = await setupTest();

  await expect(configureImpd({ token: ctx.token }, { IMP_URL: ctx.impd.url })).rejects.toThrow(
    "set the provider's url",
  );
});

test('it refuses a provider with no token', async () => {
  const ctx = await setupTest();

  await expect(configureImpd({ url: ctx.impd.url }, {})).rejects.toThrow('IMP_TOKEN');
});

test('it refuses an impd that does not report secret generations', async () => {
  const ctx = await setupTest({ features: { secretGenerations: false } });

  await expect(configureImpd({ url: ctx.impd.url, token: ctx.token }, {})).rejects.toThrow(
    'secretGenerations',
  );
});

test('it refuses an impd from before 9.0.0, which does not report grant scopes', async () => {
  const ctx = await setupTest({ features: { grantScopes: false } });

  await expect(configureImpd({ url: ctx.impd.url, token: ctx.token }, {})).rejects.toThrow(
    'older than 9.0.0',
  );
});

test('it refuses a token that reaches only some imps', async () => {
  const ctx = await setupTest();

  const limited = await ctx.impd.client.tokens.create({
    name: 'build-bot',
    scope: 'manage',
    imps: ['build-*'],
  });

  await expect(configureImpd({ url: ctx.impd.url, token: limited.secret }, {})).rejects.toThrow(
    'some imps',
  );
});

test('it refuses a token whose grants manage only one project', async () => {
  const ctx = await setupTest();

  const limited = await ctx.impd.client.tokens.create({
    name: 'build-bot',
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  await expect(configureImpd({ url: ctx.impd.url, token: limited.secret }, {})).rejects.toThrow(
    'some imps',
  );
});

test('it accepts a token whose only grant is manage on every imp', async () => {
  const ctx = await setupTest();

  const wide = await ctx.impd.client.tokens.create({
    name: 'build-bot',
    grants: [{ scope: 'manage', on: 'all' }],
  });

  await expect(configureImpd({ url: ctx.impd.url, token: wide.secret }, {})).resolves.toBeDefined();
});

test('it stays unconfigured and calls nothing while the config is unknown in a preview', async () => {
  const ctx = await setupTest();
  const client = await configureImpd({ url: UNKNOWN, token: ctx.token }, {});

  expect(client).toBeNull();
  expect(ctx.impd.calls).toStrictEqual([]);
});

test('it keeps the token out of the error when impd is unreachable', async () => {
  const token = 'dummy-token-for-an-unreachable-impd';

  const error = await configureImpd({ url: 'http://127.0.0.1:1', token }, {}).catch(
    (error_: unknown) => error_,
  );

  expect(String(error)).not.toContain(token);
  expect(error).toBeInstanceOf(Error);
});
