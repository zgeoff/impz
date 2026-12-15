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
      { scope: { kind: 'github-app', repositories: 'all' } },
    ),
  ).toStrictEqual({ kind: 'scope-kind', secretKind: 'oauth', scopeKind: 'github-app' });
});

test('#pickScopeForGrant gives a grant restored from before scopes every repo of a github-app secret only', () => {
  expect([
    pickScopeForGrant({ kind: 'github-app', githubApp: null }, { isUnscopedRestore: true }),
    pickScopeForGrant({ kind: 'static', githubApp: null }, { isUnscopedRestore: true }),
  ]).toStrictEqual([
    { kind: 'picked', scope: { kind: 'github-app', repositories: 'all' } },
    { kind: 'picked', scope: null },
  ]);
});

test.each([
  ['another client ID', { clientId: 'Iv1.other', installationId: '4242', permissions: null }],
  ['another installation ID', { clientId: 'Iv1.app', installationId: '1', permissions: null }],
  [
    'a permission set where the secret has none',
    { clientId: 'Iv1.app', installationId: '4242', permissions: { contents: 'read' } },
  ],
])('#pickScopeForGrant refuses a restored grant whose binding has %s', (_name, binding) => {
  const secret = {
    kind: 'github-app',
    githubApp: {
      clientId: 'Iv1.app',
      installationId: '4242',
    },
  } as const;

  expect(
    pickScopeForGrant(secret, {
      scope: { kind: 'github-app', repositories: ['widgets'] },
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
          installationId: '4242',
          permissions: { contents: 'read' },
        },
      },
      {
        scope: { kind: 'github-app', repositories: 'all' },
        binding: {
          clientId: 'Iv1.app',
          installationId: '4242',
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
          installationId: '4242',
          permissions: { issues: 'write', contents: 'read' },
        },
      },
      {
        scope: { kind: 'github-app', repositories: ['widgets'] },
        binding: {
          clientId: 'Iv1.app',
          installationId: '4242',
          permissions: { contents: 'read', issues: 'write' },
        },
      },
    ),
  ).toStrictEqual({
    kind: 'picked',
    scope: { kind: 'github-app', repositories: ['widgets'] },
  });
});
