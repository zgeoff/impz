import { expect, test } from 'bun:test';
import { pickImpByLabel } from './pick-imp-by-label';

test.each<{ holders: string[]; picked: string | undefined }>([
  { holders: [], picked: undefined },
  { holders: ['shop/pr-142'], picked: 'shop/pr-142' },
  { holders: ['pr--shop', 'shop/pr'], picked: undefined },
])('#pickImpByLabel picks $picked from the holders $holders', (row) => {
  expect(pickImpByLabel(row.holders)).toStrictEqual(row.picked);
});
