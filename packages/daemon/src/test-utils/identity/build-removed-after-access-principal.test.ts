import { expect, test } from 'bun:test';
import { buildMockPrincipal } from './build-mock-principal';
import { buildRemovedAfterAccessPrincipal } from './build-removed-after-access-principal';

test('it runs the removal on the first read of the grants, and only then', () => {
  const calls: string[] = [];
  const principal = buildMockPrincipal({ credentialId: 'tok-1' });

  const wrapped = buildRemovedAfterAccessPrincipal(principal, () => {
    calls.push('removed');

    return Promise.resolve();
  });

  expect(calls).toStrictEqual([]);

  const first = wrapped.grants;
  const second = wrapped.grants;

  expect([calls, first, second]).toStrictEqual([['removed'], principal.grants, principal.grants]);
});

test('it keeps every other field of the principal', () => {
  const principal = buildMockPrincipal({ credentialId: 'tok-2', display: 'ci' });
  const wrapped = buildRemovedAfterAccessPrincipal(principal, () => Promise.resolve());

  expect([wrapped.credentialId, wrapped.display, wrapped.revokedBy]).toStrictEqual([
    'tok-2',
    'ci',
    ['tok-2'],
  ]);
});
