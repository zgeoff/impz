import { expect, test } from 'bun:test';
import { buildStubDatasetGUID } from './build-stub-dataset-guid';

test('it gives each transaction group a guid of its own, larger than a number holds exactly', () => {
  expect([buildStubDatasetGUID(1), buildStubDatasetGUID(2)]).toStrictEqual([
    '18446744073709551614',
    '18446744073709551613',
  ]);
});
