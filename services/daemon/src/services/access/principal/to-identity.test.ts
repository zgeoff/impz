import { expect, test } from 'bun:test';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import { toIdentity } from './to-identity';

test('#toIdentity reports a scoped token as the old scope and patterns', () => {
  const principal = buildMockPrincipal({
    kind: 'token',
    display: 'ci',
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    grantable: [{ name: 'npm', generation: 'g1' }],
    imageRefPrefix: 'ghcr.io/org/',
  });

  expect(toIdentity(principal)).toStrictEqual({
    kind: 'token',
    name: 'ci',
    scope: 'exec',
    imps: ['dev-*'],
    grantable: ['npm'],
    imageRefPrefix: 'ghcr.io/org/',
  });
});

test('#toIdentity reports a grant on every imp as null patterns', () => {
  const principal = buildMockPrincipal({ grants: [{ scope: 'manage', on: 'all' }] });

  expect(toIdentity(principal)).toMatchObject({ scope: 'manage', imps: null });
});
