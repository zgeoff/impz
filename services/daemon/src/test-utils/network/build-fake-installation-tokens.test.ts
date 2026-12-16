import { expect, test } from 'bun:test';
import { buildFakeInstallationTokens } from './build-fake-installation-tokens';

function setupTest() {
  return {
    secret: {
      name: 'app',
      generation: 'g1',
      valueFile: 'app.1',
      githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
    },
    scope: { kind: 'github-app', repositories: 'all' } as const,
  };
}

test('it answers each read from the queue and repeats the last answer', async () => {
  const ctx = setupTest();

  const fake = buildFakeInstallationTokens([
    { kind: 'token', value: 'ghs_one', expiresAt: 10 },
    { kind: 'token', value: 'ghs_two', expiresAt: 20 },
  ]);

  const first = await fake.tokens.read('imp-1', ctx.secret, ctx.scope);
  const second = await fake.tokens.read('imp-1', ctx.secret, ctx.scope);
  const third = await fake.tokens.read('imp-2', ctx.secret, ctx.scope);

  expect([first, second, third]).toMatchObject([
    { value: 'ghs_one' },
    { value: 'ghs_two' },
    { value: 'ghs_two' },
  ]);

  expect(fake.reads).toStrictEqual([
    { impId: 'imp-1', secret: 'app', scope: ctx.scope },
    { impId: 'imp-1', secret: 'app', scope: ctx.scope },
    { impId: 'imp-2', secret: 'app', scope: ctx.scope },
  ]);
});

test('it answers a read with a failure when no answer is queued', async () => {
  const ctx = setupTest();
  const fake = buildFakeInstallationTokens([]);

  const read = await fake.tokens.read('imp-1', ctx.secret, ctx.scope);

  expect(read).toMatchObject({ kind: 'failed', status: null });
});

test('it records the tokens that are dropped and rejected', async () => {
  const ctx = setupTest();
  const fake = buildFakeInstallationTokens([]);

  fake.tokens.drop('imp-1', ctx.secret, ctx.scope, 'ghs_one');

  const resend = await fake.tokens.reject('imp-1', ctx.secret, ctx.scope, {
    token: 'ghs_two',
    canRetry: true,
  });

  expect({ dropped: fake.dropped, rejections: fake.rejections, resend }).toStrictEqual({
    dropped: ['ghs_one'],
    rejections: ['ghs_two'],
    resend: true,
  });
});
