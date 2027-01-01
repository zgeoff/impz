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

test('it runs the removal on the first read of the grantable list, and not on a read of the grants', () => {
  const calls: string[] = [];
  const principal = buildMockPrincipal({ credentialId: 'tok-3' });

  const wrapped = buildRemovedAfterAccessPrincipal(
    principal,
    () => {
      calls.push('removed');

      return Promise.resolve();
    },
    { onRead: 'grantable' },
  );

  const grants = wrapped.grants;
  const before = [...calls];
  const grantable = wrapped.grantable;

  expect([before, calls, grants, grantable]).toStrictEqual([
    [],
    ['removed'],
    principal.grants,
    principal.grantable,
  ]);
});

test('it runs the removal on the read after the reads it is told to let pass', () => {
  const calls: string[] = [];
  const principal = buildMockPrincipal({ credentialId: 'tok-4' });

  const wrapped = buildRemovedAfterAccessPrincipal(
    principal,
    () => {
      calls.push('removed');

      return Promise.resolve();
    },
    { afterReads: 2 },
  );

  const reads = [wrapped.grants, wrapped.grants];
  const before = [...calls];
  const third = wrapped.grants;

  expect([before, calls, reads, third]).toStrictEqual([
    [],
    ['removed'],
    [principal.grants, principal.grants],
    principal.grants,
  ]);
});
