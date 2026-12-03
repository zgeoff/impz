import { expect, test } from 'bun:test';
import { collectStaleFetchStaging } from './collect-stale-fetch-staging';

test.each([
  ['an operation that is open', ['fetch-aa11-img-1'], ['aa11'], []],
  ['an operation that is not open', ['fetch-bb22-img-1'], ['aa11'], ['fetch-bb22-img-1']],
  [
    'two operations, one open',
    ['fetch-aa11-img-1', 'fetch-bb22-img-2', 'fetch-bb22-img-3'],
    ['aa11'],
    ['fetch-bb22-img-2', 'fetch-bb22-img-3'],
  ],
  ['a key that is another operation staging', ['new-bb22', 'img-1'], [], []],
  ['a key with no operation ID', ['fetch-', 'fetch--img-1'], [], []],
])('#collectStaleFetchStaging picks the staging of %s', (_name, keys, open, expected) => {
  expect(collectStaleFetchStaging(keys, new Set(open))).toStrictEqual(expected);
});
