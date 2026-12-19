import { expect, test } from 'bun:test';
import { pickScopeForGrant } from './pick-scope-for-grant';

test('#pickScopeForGrant needs a scope for a github-app secret', () => {
  expect(pickScopeForGrant({ kind: 'github-app', githubApp: null }, {})).toStrictEqual({
    kind: 'scope-missing',
  });
});

test('#pickScopeForGrant picks no scope for a secret of another kind', () => {
  expect(pickScopeForGrant({ kind: 'static', githubApp: null }, {})).toStrictEqual({
    kind: 'picked',
    scope: null,
  });
});

test('#pickScopeForGrant refuses a scope on a secret of another kind, naming both kinds', () => {
  expect(
    pickScopeForGrant(
      { kind: 'oauth', githubApp: null },
      { scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' } },
    ),
  ).toStrictEqual({ kind: 'scope-kind', secretKind: 'oauth', scopeKind: 'github-app' });
});

test.each([
  ['another client ID', { clientId: 'Iv1.other', permissions: null }],
  [
    'a permission set where the secret has none',
    { clientId: 'Iv1.app', permissions: { contents: 'read' } },
  ],
])('#pickScopeForGrant refuses a restored grant whose binding has %s', (_name, binding) => {
  const secret = {
    kind: 'github-app',
    githubApp: {
      clientId: 'Iv1.app',
    },
  } as const;

  expect(
    pickScopeForGrant(secret, {
      scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
      binding,
    }),
  ).toStrictEqual({ kind: 'binding-changed' });
});

test('#pickScopeForGrant refuses a restored grant whose binding has another permission level', () => {
  expect(
    pickScopeForGrant(
      {
        kind: 'github-app',
        githubApp: {
          clientId: 'Iv1.app',
          permissions: { contents: 'read' },
        },
      },
      {
        scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
        binding: {
          clientId: 'Iv1.app',
          permissions: { contents: 'write' },
        },
      },
    ),
  ).toStrictEqual({ kind: 'binding-changed' });
});

test('#pickScopeForGrant accepts a binding with the same permissions in another order', () => {
  expect(
    pickScopeForGrant(
      {
        kind: 'github-app',
        githubApp: {
          clientId: 'Iv1.app',
          permissions: { issues: 'write', contents: 'read' },
        },
      },
      {
        scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
        binding: {
          clientId: 'Iv1.app',
          permissions: { contents: 'read', issues: 'write' },
        },
      },
    ),
  ).toStrictEqual({
    kind: 'picked',
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
  });
});
