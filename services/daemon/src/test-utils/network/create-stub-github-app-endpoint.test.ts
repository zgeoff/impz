import { expect, test } from 'bun:test';
import { network } from '@impz/shared/test-utils/network';
import { createStubGithubAppEndpoint } from './create-stub-github-app-endpoint';

function setupTest() {
  const endpoint = createStubGithubAppEndpoint();

  network.use(...endpoint.handlers);

  return { endpoint };
}

test('it answers the installation of a user it was installed on, and 404 for one it was not', async () => {
  const ctx = setupTest();

  ctx.endpoint.install('octo-org', '4242');

  const found = await fetch('https://api.github.com/users/octo-org/installation');
  const missing = await fetch('https://api.github.com/users/other-org/installation');
  const body: unknown = await found.json();

  expect([found.status, body, missing.status]).toStrictEqual([
    200,
    { id: 4242, account: { login: 'octo-org', type: 'User' } },
    404,
  ]);
});

test('it answers an organization’s installation at the orgs lookup only', async () => {
  const ctx = setupTest();

  ctx.endpoint.install('gizmo-co', '5151', 'Organization');

  const asUser = await fetch('https://api.github.com/users/gizmo-co/installation');
  const asOrg = await fetch('https://api.github.com/orgs/gizmo-co/installation');

  expect([asUser.status, asOrg.status, ctx.endpoint.lookups]).toStrictEqual([
    404,
    200,
    ['users/gizmo-co', 'orgs/gizmo-co'],
  ]);
});

test('it names each repo of a token by the installation’s account', async () => {
  const ctx = setupTest();

  ctx.endpoint.install('octo-org', '4242');
  ctx.endpoint.issue('ghs_fake', () => Date.UTC(2030, 0, 1));

  const answer = await fetch('https://api.github.com/app/installations/4242/access_tokens', {
    method: 'POST',
    body: JSON.stringify({ repositories: ['widgets'] }),
  });

  const body: unknown = await answer.json();

  expect(body).toMatchObject({
    token: 'ghs_fake',
    repositories: [{ name: 'widgets', full_name: 'octo-org/widgets', id: 1000 }],
  });
});

test('it answers 404 for a token of an installation it does not know, and takes no queued answer', async () => {
  const ctx = setupTest();

  ctx.endpoint.issue('ghs_fake', () => Date.UTC(2030, 0, 1));

  const unknown = await fetch('https://api.github.com/app/installations/4242/access_tokens', {
    method: 'POST',
  });

  ctx.endpoint.install('octo-org', '4242');

  const known = await fetch('https://api.github.com/app/installations/4242/access_tokens', {
    method: 'POST',
  });

  const body: unknown = await known.json();

  expect([unknown.status, body]).toMatchObject([404, { token: 'ghs_fake' }]);
});

test('it answers the App, and the status a test queued for it', async () => {
  const ctx = setupTest();

  ctx.endpoint.refuseApp(401);

  const refused = await fetch('https://api.github.com/app');
  const answered = await fetch('https://api.github.com/app');

  expect([refused.status, answered.status, ctx.endpoint.appRequests]).toMatchObject([
    401,
    200,
    [{ authorization: null }, { authorization: null }],
  ]);
});
