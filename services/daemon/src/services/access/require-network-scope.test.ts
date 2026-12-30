import { expect, test } from 'bun:test';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { requireNetworkScope } from './require-network-scope';

test('#requireNetworkScope accepts a principal with manage on every imp', () => {
  const principal = buildMockPrincipal({ grants: [{ scope: 'manage', on: 'all' }] });

  expect(() => {
    requireNetworkScope(principal);
  }).not.toThrow();
});

test('#requireNetworkScope refuses a principal with manage on some imps only', () => {
  const principal = buildMockPrincipal({
    kind: 'token',
    display: 'dev',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
  });

  expect(() => {
    requireNetworkScope(principal);
  }).toThrowWithMessage(
    Error,
    'token dev is limited to some imps, so it cannot put an imp on a network',
  );
});

test('#requireNetworkScope refuses a principal with read on every imp and manage on some', () => {
  const principal = buildMockPrincipal({
    grants: [
      { scope: 'read', on: 'all' },
      { scope: 'manage', on: { names: ['dev-*'] } },
    ],
  });

  expect(() => {
    requireNetworkScope(principal);
  }).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
});
