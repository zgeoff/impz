import { expect, test } from 'bun:test';
import { network } from '@impz/shared/test-utils/network';
import { createFakeGitHub } from '@zgeoff/testing/github';
import { signAppJwt } from '../../network/broker/secrets/sign-app-jwt';
import { updateMintedRepoID } from './update-minted-repo-id';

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

test('it gives the repo of that name another ID, and keeps the ID of every other repo', async () => {
  const ctx = setupTest();
  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.repos.seed({ fullName: 'octo-org/widgets', id: 1000 });
  ctx.github.repos.seed({ fullName: 'octo-org/gadgets', id: 1001 });

  ctx.github.installations.seed({
    id: 4242,
    appID: app.id,
    repos: ['octo-org/widgets', 'octo-org/gadgets'],
  });

  updateMintedRepoID(ctx.github, 'octo-org/widgets', 2000);

  const answer = await ctx.mint(app.privateKey);
  const body: unknown = await answer.json();

  expect(body).toMatchObject({
    repositories: [
      { full_name: 'octo-org/widgets', id: 2000 },
      { full_name: 'octo-org/gadgets', id: 1001 },
    ],
  });
});
