import { expect, test } from 'bun:test';
import { network } from '@impz/shared/test-utils/network';
import { createFakeGitHub } from '@zgeoff/testing/github';
import { signAppJwt } from '../../services/secrets-and-grants/github-app/sign-app-jwt';
import { buildMockGithubAppKey } from './build-mock-github-app-key';
import { interceptMints } from './intercept-mints';

function setupTest() {
  const github = createFakeGitHub();

  network.use(...github.handlers);

  return {
    github,
    mint: (privateKey: string, query = '') =>
      fetch(`https://api.github.com/app/installations/4242/access_tokens${query}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${signAppJwt(privateKey, 'Iv1.fakeclient', Date.now())}`,
        },
      }),
  };
}

test('it answers a granted token with the answer of the test', async () => {
  const ctx = setupTest();
  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({ id: 4242, appID: app.id, account: 'octo-org' });

  interceptMints(ctx.github, () => Response.json({ message: 'try later' }, { status: 503 }));

  const answer = await ctx.mint(app.privateKey);

  expect(answer.status).toBe(503);
});

test('it answers a granted token whose request has a query', async () => {
  const ctx = setupTest();
  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({ id: 4242, appID: app.id, account: 'octo-org' });

  interceptMints(ctx.github, () => Response.json({ message: 'try later' }, { status: 503 }));

  const answer = await ctx.mint(app.privateKey, '?per_page=1');

  expect(answer.status).toBe(503);
});

test('it hands the test the granted token', async () => {
  const ctx = setupTest();
  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    id: 4242,
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_fake'],
  });

  interceptMints(ctx.github, (granted) => granted);

  const answer = await ctx.mint(app.privateKey);
  const body: unknown = await answer.json();

  expect(body).toMatchObject({ token: 'ghs_fake' });
});

test('it keeps the refusal of a request that GitHub does not take', async () => {
  const ctx = setupTest();
  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({ id: 4242, appID: app.id, account: 'octo-org' });

  interceptMints(ctx.github, () => Response.json({ message: 'try later' }, { status: 503 }));

  const answer = await ctx.mint(buildMockGithubAppKey().privateKeyPem);

  expect(answer.status).toBe(401);
});
