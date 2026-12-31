import { expect, test } from 'bun:test';
import { SECRET_PRESETS } from '@impz/api';
import type { GrantedRule } from '../../../services/secrets-and-grants/storage/types';
import { isSameGrant } from './is-same-grant';

function setupTest() {
  const rule: GrantedRule = {
    impID: 'imp-1',
    secretName: 'app',
    kind: 'github-app',
    rule: SECRET_PRESETS.github.rules[0] ?? { host: 'api.github.com', header: 'authorization' },
    env: [],
    valueFile: 'app.aaaa',
    generation: 'g1',
    githubApp: null,
    filter: null,
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets', 'gadgets'] },
  };

  return { rule };
}

test('it finds a grant read twice the same', () => {
  const ctx = setupTest();

  expect(isSameGrant(ctx.rule, { ...ctx.rule })).toBeTrue();
});

test('it finds a scope whose repos are read in another order the same', () => {
  const ctx = setupTest();

  expect(
    isSameGrant(ctx.rule, {
      ...ctx.rule,
      scope: { kind: 'github-app', owner: 'octo-org', repositories: ['Gadgets', 'widgets'] },
    }),
  ).toBeTrue();
});

test.each([
  ['secret', { secretName: 'other' }],
  ['generation', { generation: 'g2' }],
  ['value file', { valueFile: 'app.bbbb' }],
  ['filter', { filter: { methods: ['GET'] } }],
  ['scope', { scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] } }],
  [
    'scope to every repo',
    { scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' } },
  ],
] as const)('it finds a grant whose %s changed between reads another grant', (_name, change) => {
  const ctx = setupTest();

  expect(isSameGrant(ctx.rule, { ...ctx.rule, ...change })).toBeFalse();
});
