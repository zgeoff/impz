import { expect, test } from 'bun:test';
import { SECRET_PRESETS } from '@impz/api';
import type { GrantedRule } from '../../../platform/db/create-checked-grant';
import { isSameGrant } from './is-same-grant';

function setupTest() {
  const rule: GrantedRule = {
    secretName: 'app',
    kind: 'github-app',
    rule: SECRET_PRESETS.github.rules[0] ?? { host: 'api.github.com', header: 'authorization' },
    env: [],
    valueFile: 'app.aaaa',
    generation: 'g1',
    githubApp: null,
    filter: null,
  };

  return { rule };
}

test('it finds a grant read twice the same', () => {
  const ctx = setupTest();

  expect(isSameGrant(ctx.rule, { ...ctx.rule })).toBeTrue();
});

test.each([
  ['secret', { secretName: 'other' }],
  ['generation', { generation: 'g2' }],
  ['value file', { valueFile: 'app.bbbb' }],
  ['filter', { filter: { methods: ['GET'] } }],
] as const)('it finds a grant whose %s changed between reads another grant', (_name, change) => {
  const ctx = setupTest();

  expect(isSameGrant(ctx.rule, { ...ctx.rule, ...change })).toBeFalse();
});
