import { expect, test } from 'bun:test';
import { network } from '@impz/shared/test-utils/network';
import { createFakeGitHub } from '@zgeoff/testing/github';
import { signAppJwt } from '../../services/secrets-and-grants/github-app/sign-app-jwt';
import { updateMintAnswers } from './update-mint-answers';

function setupTest() {
  const github = createFakeGitHub();

  network.use(...github.handlers);

  return {
    github,
    mint: (privateKey: string) =>
      fetch('https://api.github.com/app/installations/4242/access_tokens', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${signAppJwt(privateKey, 'Iv1.fakeclient', Date.now())}`,
        },
      }),
  };
}

test('it changes the fields given, and keeps the rest of the answer', async () => {
  const ctx = setupTest();
  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    id: 4242,
    appID: app.id,
    account: 'octo-org',
    permissions: { contents: 'read' },
    tokens: ['ghs_fake'],
  });

  updateMintAnswers(ctx.github, (answer) => ({
    permissions: { ...answer.permissions, metadata: 'read' },
  }));

  const answer = await ctx.mint(app.privateKey);
  const body: unknown = await answer.json();

  expect([answer.status, body]).toStrictEqual([
    201,
    {
      token: 'ghs_fake',
      expires_at: expect.any(String),
      permissions: { contents: 'read', metadata: 'read' },
      repository_selection: 'all',
    },
  ]);
});
