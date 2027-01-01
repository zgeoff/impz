import { expect, test } from 'bun:test';
import { buildMockStoredGrant } from '../test-utils/build-mock-stored-grant';
import { pickGrantCheck } from './pick-grant-check';

test('#pickGrantCheck allows a grant the passkey approved its own scopes', () => {
  const grant = buildMockStoredGrant({ approvedBy: 'passkey', scopes: ['read', 'exec'] });

  expect(pickGrantCheck(grant, null)).toStrictEqual({ kind: 'allow', scopes: ['read', 'exec'] });
});

test.each([
  ['manage', ['read', 'exec']],
  ['exec', ['read', 'exec']],
] as const)(
  '#pickGrantCheck allows an exec grant of a %s token the scopes %p',
  (tokenScope, scopes) => {
    const grant = buildMockStoredGrant({ approvedBy: 'token:tok-1', scopes: ['read', 'exec'] });

    expect(pickGrantCheck(grant, { scope: tokenScope, imps: ['dev-*'] })).toStrictEqual({
      kind: 'allow',
      scopes,
    });
  },
);

test.each<[string, Parameters<typeof pickGrantCheck>[1]]>([
  ['a removed token', null],
  ['a token that lost the scope', { scope: 'read', imps: null }],
  ['a token past whose imps it reaches', { scope: 'manage', imps: ['web-*'] }],
])('#pickGrantCheck revokes a grant approved by %s', (_what, covers) => {
  const grant = buildMockStoredGrant({
    approvedBy: 'token:tok-1',
    scopes: ['read', 'exec'],
    limits: { imps: ['dev-a'], grantable: false },
  });

  expect(pickGrantCheck(grant, covers)).toStrictEqual({
    kind: 'revoke',
    reason: 'the token that approved it no longer covers it',
  });
});

test('#pickGrantCheck revokes a grant over every imp whose token now has patterns', () => {
  const grant = buildMockStoredGrant({
    approvedBy: 'token:tok-1',
    scopes: ['read'],
    limits: { imps: null, grantable: false },
  });

  expect(pickGrantCheck(grant, { scope: 'manage', imps: ['dev-*'] })).toStrictEqual({
    kind: 'revoke',
    reason: 'the token that approved it no longer covers it',
  });
});
