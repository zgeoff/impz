import { expect, test } from 'bun:test';
import { ROOT_TOKEN_ID } from '../../../platform/caller/constants';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import { findGrantAuthority } from './find-grant-authority';

test('#findGrantAuthority names the token of a principal with a grant on every imp, with no generation to match', () => {
  const principal = buildMockPrincipal({ credentialId: 'tok-all' });

  expect(findGrantAuthority(principal, 'gh')).toStrictEqual({
    tokenId: 'tok-all',
    generation: null,
  });
});

test('#findGrantAuthority puts no limit on the root token', () => {
  const principal = buildMockPrincipal({ credentialId: ROOT_TOKEN_ID });

  expect(findGrantAuthority(principal, 'gh')).toBeNull();
});

test('#findGrantAuthority puts no limit on a principal that holds no token row', () => {
  const principal = buildMockPrincipal({ kind: 'tailnet' });

  expect(findGrantAuthority(principal, 'gh')).toBeNull();
});

test('#findGrantAuthority gives a limited token principal its token and the listed generation', () => {
  const principal = buildMockPrincipal({
    credentialId: 'tok-1',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    grantable: [{ name: 'gh', generation: 'gen-gh' }],
  });

  expect(findGrantAuthority(principal, 'gh')).toStrictEqual({
    tokenId: 'tok-1',
    generation: 'gen-gh',
  });
});

test('#findGrantAuthority throws for a secret the principal’s list does not name', () => {
  const principal = buildMockPrincipal({
    display: 'ci',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
  });

  expect(() => findGrantAuthority(principal, 'gh')).toThrowWithMessage(
    Error,
    'token ci reached a grant of gh it may not make',
  );
});

test('#findGrantAuthority throws for a limited principal that holds no token', () => {
  const principal = buildMockPrincipal({
    kind: 'tailnet',
    display: 'alice',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    grantable: [{ name: 'gh', generation: 'gen-gh' }],
  });

  expect(() => findGrantAuthority(principal, 'gh')).toThrowWithMessage(
    Error,
    'tailnet alice reached a grant of gh it may not make',
  );
});
