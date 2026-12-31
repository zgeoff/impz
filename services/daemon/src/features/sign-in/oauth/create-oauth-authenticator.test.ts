import { expect, test } from 'bun:test';
import type { GrantID, OAuthClientID } from '@zgeoff/mcp-auth';
import { toTagged } from '@zgeoff/std';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import { createOAuthAuthenticator } from './create-oauth-authenticator';

test('it gives the principal that a grant’s access reads', async () => {
  const principal = buildMockPrincipal({ kind: 'oauth', credentialId: 'grant-1' });

  const access: Parameters<typeof createOAuthAuthenticator>[0] = {
    kind: 'oauth',
    grantID: toTagged<GrantID>('grant-1'),
    clientID: toTagged<OAuthClientID>('impc_conn'),
    clientName: 'conn',
    scopes: ['read'],
    limits: { imps: null, grantable: false },
  };

  const answer = await createOAuthAuthenticator(access, () =>
    Promise.resolve(principal),
  ).authenticate(new Request('http://imp:7070/mcp'));

  expect(answer).toStrictEqual({ kind: 'principal', principal });
});

test('it refuses an access whose grant or approving token went', async () => {
  const access: Parameters<typeof createOAuthAuthenticator>[0] = {
    kind: 'oauth',
    grantID: toTagged<GrantID>('grant-1'),
    clientID: toTagged<OAuthClientID>('impc_conn'),
    clientName: 'conn',
    scopes: ['read'],
    limits: { imps: null, grantable: false },
  };

  const answer = await createOAuthAuthenticator(access, () => Promise.resolve(null)).authenticate(
    new Request('http://imp:7070/mcp'),
  );

  expect(answer).toStrictEqual({
    kind: 'refused',
    message: 'the grant or its approving token is gone',
  });
});
