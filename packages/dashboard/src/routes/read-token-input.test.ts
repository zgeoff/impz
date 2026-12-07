import { expect, test } from 'bun:test';
import { listTokenGrants, readTokenInput } from './read-token-input';
import type { TokenInput } from './read-token-input';

test.each<{ title: string; fields: readonly (readonly [string, string])[]; expected: TokenInput }>([
  {
    title: 'a scope with no imps',
    fields: [
      ['name', 'ci'],
      ['scope', 'exec'],
      ['imps', ''],
    ],
    expected: { name: 'ci', scope: 'exec' },
  },
  {
    title: 'a scope with imps',
    fields: [
      ['name', 'ci'],
      ['scope', 'exec'],
      ['imps', 'dev-*, ci-*'],
    ],
    expected: { name: 'ci', scope: 'exec', imps: ['dev-*', 'ci-*'] },
  },
  {
    title: 'the scope and imps as the first grant, and an added row',
    fields: [
      ['name', 'ci'],
      ['scope', 'read'],
      ['imps', 'dev-*'],
      ['grant-scope', 'exec'],
      ['grant-selector', 'project=shop,label=tier=web'],
    ],
    expected: {
      name: 'ci',
      grants: [
        { scope: 'read', on: { names: ['dev-*'] } },
        { scope: 'exec', on: { projects: ['shop'], labels: { tier: 'web' } } },
      ],
    },
  },
  {
    title: 'every imp as the first grant when imps is empty',
    fields: [
      ['name', 'ci'],
      ['scope', 'read'],
      ['imps', ''],
      ['grant-scope', 'manage'],
      ['grant-selector', 'all'],
    ],
    expected: {
      name: 'ci',
      grants: [
        { scope: 'read', on: 'all' },
        { scope: 'manage', on: 'all' },
      ],
    },
  },
  {
    title: 'only the added rows when the scope is empty',
    fields: [
      ['name', 'ci'],
      ['scope', ''],
      ['imps', ''],
      ['grant-scope', 'exec'],
      ['grant-selector', 'project=shop'],
    ],
    expected: { name: 'ci', grants: [{ scope: 'exec', on: { projects: ['shop'] } }] },
  },
])('#readTokenInput reads $title', (row) => {
  const form = new FormData();

  for (const [key, value] of row.fields) {
    form.append(key, value);
  }

  expect(readTokenInput(form)).toStrictEqual(row.expected);
});

test('#readTokenInput refuses an added row whose selector does not parse', () => {
  const form = new FormData();

  form.append('name', 'ci');
  form.append('scope', 'read');
  form.append('grant-scope', 'exec');
  form.append('grant-selector', 'team=web');

  expect(() => readTokenInput(form)).toThrow('team is not a selector key');
});

test('#readTokenInput refuses an empty scope with no added row', () => {
  const form = new FormData();

  form.append('name', 'ci');
  form.append('scope', '');

  expect(() => readTokenInput(form)).toThrow('choose a scope, or add a grant');
});

test.each([
  {
    title: 'its grants',
    token: {
      scope: 'exec' as const,
      imps: [],
      grants: [{ scope: 'exec' as const, on: 'all' as const }],
    },
    expected: [{ scope: 'exec', on: 'all' }],
  },
  {
    title: 'the grant of its scope on every imp',
    token: { scope: 'exec' as const, imps: null },
    expected: [{ scope: 'exec', on: 'all' }],
  },
  {
    title: 'the grant of its scope and imps',
    token: { scope: 'exec' as const, imps: ['dev-*'] },
    expected: [{ scope: 'exec', on: { names: ['dev-*'] } }],
  },
])('#listTokenGrants gives a token $title', (row) => {
  expect(listTokenGrants(row.token)).toStrictEqual(row.expected);
});
