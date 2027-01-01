import { expect, test } from 'bun:test';
import { buildMockPrincipal } from '../../test-utils/services/build-mock-principal';
import { checkNetworkScope } from './check-network-scope';

test('it accepts a principal with manage on every imp', () => {
  const principal = buildMockPrincipal({ grants: [{ scope: 'manage', on: 'all' }] });

  expect(checkNetworkScope(principal)).toBeNull();
});

test('it refuses a principal with manage on some imps only', () => {
  const principal = buildMockPrincipal({
    kind: 'token',
    display: 'dev',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
  });

  expect(checkNetworkScope(principal)).toMatchObject({
    code: 'FORBIDDEN',
    message: 'token dev is limited to some imps, so it cannot put an imp on a network',
  });
});

test('it refuses a principal with read on every imp and manage on some', () => {
  const principal = buildMockPrincipal({
    grants: [
      { scope: 'read', on: 'all' },
      { scope: 'manage', on: { names: ['dev-*'] } },
    ],
  });

  expect(checkNetworkScope(principal)).toMatchObject({ code: 'FORBIDDEN' });
});
