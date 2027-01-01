import { expect, test } from 'bun:test';
import { buildMockPrincipal } from '../../../test-utils/services/build-mock-principal';
import { canGiveSecret } from './can-give-secret';

test('#canGiveSecret lets a principal that manages every imp give any secret', () => {
  expect(canGiveSecret(buildMockPrincipal(), { name: 'gh', generation: 'gen-gh' })).toBeTrue();
});

test.each([
  ['the listed secret at its listed generation', { name: 'gh', generation: 'gen-gh' }, true],
  ['a listed secret that was bound again', { name: 'gh', generation: 'gen-new' }, false],
  ['a secret that is not listed', { name: 'npm', generation: 'gen-gh' }, false],
] as const)('#canGiveSecret answers a limited principal about %s', (_case, secret, expected) => {
  const principal = buildMockPrincipal({
    credentialId: 'tok-1',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    grantable: [{ name: 'gh', generation: 'gen-gh' }],
  });

  expect(canGiveSecret(principal, secret)).toBe(expected);
});

test('#canGiveSecret lets a limited principal with no list give no secret', () => {
  const principal = buildMockPrincipal({
    kind: 'tailnet',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
  });

  expect(canGiveSecret(principal, { name: 'gh', generation: 'gen-gh' })).toBeFalse();
});
