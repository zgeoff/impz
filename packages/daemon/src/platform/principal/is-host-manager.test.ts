import { expect, test } from 'bun:test';
import { buildMockCaller } from '../../test-utils/identity/build-mock-caller';
import { isHostManager } from './is-host-manager';
import { toPrincipal } from './to-principal';

function setupTest() {
  return {
    buildPrincipal: (overrides: Parameters<typeof buildMockCaller>[0]) =>
      toPrincipal(buildMockCaller(overrides), 'host-1'),
  };
}

test('#isHostManager is true for a principal with manage on every imp', () => {
  const ctx = setupTest();

  expect(isHostManager(ctx.buildPrincipal({ scope: 'manage', imps: null }), 1000)).toBeTrue();
});

test('#isHostManager is false for a principal with manage on only some imps', () => {
  const ctx = setupTest();

  expect(isHostManager(ctx.buildPrincipal({ scope: 'manage', imps: ['dev-*'] }), 1000)).toBeFalse();
});

test('#isHostManager is false for a principal with exec on every imp', () => {
  const ctx = setupTest();

  expect(isHostManager(ctx.buildPrincipal({ scope: 'exec', imps: null }), 1000)).toBeFalse();
});

test('#isHostManager is false for a principal whose credential has expired', () => {
  const ctx = setupTest();
  const principal = ctx.buildPrincipal({ scope: 'manage', imps: null, expiresAt: 500 });

  expect(isHostManager(principal, 1000)).toBeFalse();
});
