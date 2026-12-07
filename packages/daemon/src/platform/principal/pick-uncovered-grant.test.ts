import { expect, test } from 'bun:test';
import type { AccessGrant } from '@impz/api';
import { pickUncoveredGrant } from './pick-uncovered-grant';

test.each<[string, AccessGrant[], AccessGrant[], AccessGrant | null]>([
  [
    'all covers a selector',
    [{ scope: 'manage', on: 'all' }],
    [{ scope: 'exec', on: { projects: ['shop'] } }],
    null,
  ],
  [
    'a lower scope covers nothing higher',
    [{ scope: 'exec', on: 'all' }],
    [{ scope: 'manage', on: { projects: ['shop'] } }],
    { scope: 'manage', on: { projects: ['shop'] } },
  ],
  [
    'a names grant covers no projects grant',
    [{ scope: 'manage', on: { names: ['dev-*'] } }],
    [{ scope: 'exec', on: { projects: ['shop'] } }],
    { scope: 'exec', on: { projects: ['shop'] } },
  ],
  [
    'it returns the first grant that is not covered',
    [{ scope: 'exec', on: { projects: ['shop'] } }],
    [
      { scope: 'read', on: { projects: ['shop'] } },
      { scope: 'read', on: { projects: ['blog'] } },
      { scope: 'read', on: 'all' },
    ],
    { scope: 'read', on: { projects: ['blog'] } },
  ],
  [
    'one of several own grants may cover',
    [
      { scope: 'read', on: 'all' },
      { scope: 'manage', on: { projects: ['shop'] } },
    ],
    [{ scope: 'exec', on: { projects: ['shop'] } }],
    null,
  ],
  ['no wanted grants are all covered', [{ scope: 'read', on: 'all' }], [], null],
])('#pickUncoveredGrant %s', (_label, own, wanted, expected) => {
  expect(pickUncoveredGrant(own, wanted)).toStrictEqual(expected);
});
