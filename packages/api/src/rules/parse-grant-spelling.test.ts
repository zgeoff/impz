import { expect, test } from 'bun:test';
import type { AccessGrant } from '../schemas/access-grant-schema';
import { formatGrantSpelling } from './format-grant-spelling';
import { parseGrantSpelling } from './parse-grant-spelling';

test.each<[string, AccessGrant]>([
  ['read:all', { scope: 'read', on: 'all' }],
  ['exec:project=shop', { scope: 'exec', on: { projects: ['shop'] } }],
  ['exec:project=shop,project=-', { scope: 'exec', on: { projects: ['shop', '-'] } }],
  [
    'exec:project=shop,label=tier=web',
    { scope: 'exec', on: { projects: ['shop'], labels: { tier: 'web' } } },
  ],
  ['manage:name=dev-*,name=ci-*', { scope: 'manage', on: { names: ['dev-*', 'ci-*'] } }],
  [
    'read:owner=host:a|token:one',
    { scope: 'read', on: { owners: [{ iss: 'host:a', sub: 'token:one' }] } },
  ],
  [
    'read:owner=https://id.test/|auth0|123',
    { scope: 'read', on: { owners: [{ iss: 'https://id.test/', sub: 'auth0|123' }] } },
  ],
  [
    String.raw`read:project=shop,owner=host\,a|token\\one`,
    {
      scope: 'read',
      on: { projects: ['shop'], owners: [{ iss: 'host,a', sub: String.raw`token\one` }] },
    },
  ],
  [
    String.raw`read:owner=a\|b|c\,d`,
    { scope: 'read', on: { owners: [{ iss: 'a|b', sub: 'c,d' }] } },
  ],
  ['read:{}', { scope: 'read', on: {} }],
  [
    'manage:project=shop,label=tier=web,label=team=blue,name=pr-*',
    {
      scope: 'manage',
      on: { projects: ['shop'], labels: { tier: 'web', team: 'blue' }, names: ['pr-*'] },
    },
  ],
])('#parseGrantSpelling reads %s and #formatGrantSpelling prints it back', (text, grant) => {
  expect({ parsed: parseGrantSpelling(text), printed: formatGrantSpelling(grant) }).toStrictEqual({
    parsed: { grant },
    printed: text,
  });
});

test.each([
  ['no colon', 'exec', /not <scope>:<selector>/u],
  ['an unknown scope', 'admin:all', /scope read, exec or manage/u],
  ['an empty selector', 'exec:', /not <key>=<value>/u],
  ['an unknown key', 'exec:team=web', /team is not a selector key/u],
  ['a key with no value', 'exec:project=', /not <key>=<value>/u],
  ['a label with no value', 'exec:label=tier', /not label=<key>=<value>/u],
  ['an owner with no subject', 'exec:owner=host:a', /not owner=<iss>\|<sub>/u],
  ['a bad project name', 'exec:project=Shop', /3 to 30 lowercase/u],
  ['a bad name glob', 'exec:name=Dev', /must be an imp name/u],
  ['a trailing comma', 'exec:project=shop,', /an empty entry/u],
  ['a label key twice with two values', 'exec:label=tier=web,label=tier=db', /repeats label tier/u],
  ['a label key twice with one value', 'exec:label=tier=web,label=tier=web', /repeats label tier/u],
  ['a label key named __proto__', 'exec:label=__proto__=x', /__proto__ is reserved/u],
])('#parseGrantSpelling refuses %s', (_label, text, message) => {
  expect(parseGrantSpelling(text).error).toMatch(message);
});

test('#parseGrantSpelling refuses a self grant, which only an imp holds', () => {
  expect(parseGrantSpelling('exec:self').error).toMatch(/not <key>=<value>/u);
});

test('#parseGrantSpelling refuses 33 projects', () => {
  const text = `exec:${Array.from({ length: 33 }, () => 'project=shop').join(',')}`;

  expect(parseGrantSpelling(text).error).toBeString();
});

test('#formatGrantSpelling prints a self grant', () => {
  expect(formatGrantSpelling({ scope: 'exec', on: 'self' })).toBe('exec:self');
});

test('#parseGrantSpelling reads back an owner subject that ends in a space', () => {
  const grant: AccessGrant = {
    scope: 'read',
    on: { owners: [{ iss: 'host:a', sub: 'alpha,beta ' }] },
  };

  expect(parseGrantSpelling(formatGrantSpelling(grant))).toStrictEqual({ grant });
});
