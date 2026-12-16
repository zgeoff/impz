import { expect, test } from 'bun:test';
import { collectIssuersSharingKeys } from './collect-issuers-sharing-keys';

test.each([
  {
    row: 'one key under two issuers',
    rows: [
      { issuer: 'host:a', keys: '[{"x":"k1"}]' },
      { issuer: 'host:b', keys: '[{"x":"k1"}]' },
      { issuer: 'host:c', keys: '[{"x":"k2"}]' },
    ],
    shared: ['host:a', 'host:b'],
  },
  {
    row: 'a different key under each issuer',
    rows: [
      { issuer: 'host:a', keys: '[{"x":"k1"}]' },
      { issuer: 'host:b', keys: '[{"x":"k2"}]' },
    ],
    shared: [],
  },
  {
    row: 'a key that repeats inside one issuer',
    rows: [{ issuer: 'host:a', keys: '[{"x":"k1"},{"x":"k1"}]' }],
    shared: [],
  },
  {
    row: 'keys that are not JSON',
    rows: [
      { issuer: 'host:a', keys: 'not json' },
      { issuer: 'host:b', keys: 'not json' },
    ],
    shared: [],
  },
])('it finds $shared among $row', (row) => {
  expect(collectIssuersSharingKeys(row.rows).toSorted()).toStrictEqual([...row.shared]);
});
