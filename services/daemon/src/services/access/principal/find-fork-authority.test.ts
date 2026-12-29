import { expect, test } from 'bun:test';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import { findForkAuthority } from './find-fork-authority';

test('#findForkAuthority puts no limit on a principal with a grant on every imp', () => {
  expect(findForkAuthority(buildMockPrincipal())).toBeNull();
});

test('#findForkAuthority gives a limited token principal its token and its list', () => {
  const principal = buildMockPrincipal({
    credentialId: 'tok-1',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    grantable: [{ name: 'gh', generation: 'gen-gh' }],
  });

  expect(findForkAuthority(principal)).toStrictEqual({
    tokenId: 'tok-1',
    grantable: [{ name: 'gh', generation: 'gen-gh' }],
  });
});

test('#findForkAuthority gives a limited principal with no token a null token', () => {
  const principal = buildMockPrincipal({
    kind: 'tailnet',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
  });

  expect(findForkAuthority(principal)).toStrictEqual({ tokenId: null, grantable: [] });
});
