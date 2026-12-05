import { expect, test } from 'bun:test';
import { buildTokenPrincipal } from './build-token-principal';

test('it builds the principal of a token with its grants, secrets and revocation ID', () => {
  const principal = buildTokenPrincipal(
    {
      id: 't1',
      name: 'ci',
      scope: 'exec',
      imps: ['dev-*'],
      grantable: [{ name: 'npm', generation: 'g1' }],
      imageRefPrefix: 'ghcr.io/org/',
    },
    'h1',
  );

  expect(principal).toStrictEqual({
    id: { iss: 'host:h1', sub: 'token:t1' },
    kind: 'token',
    display: 'ci',
    leaseDisplay: 'ci',
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    grantable: [{ name: 'npm', generation: 'g1' }],
    imageRefPrefix: 'ghcr.io/org/',
    credentialId: 't1',
    revokedBy: ['t1'],
    expiresAt: null,
    impId: null,
    canOwn: true,
  });
});
