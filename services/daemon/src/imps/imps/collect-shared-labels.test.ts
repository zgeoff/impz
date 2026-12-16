import { expect, test } from 'bun:test';
import { collectSharedLabels } from './collect-shared-labels';

interface Imp {
  readonly project: string | null;
  readonly name: string;
}

test.each<{ imps: Imp[]; shared: { label: string; imps: string[] }[] }>([
  { imps: [], shared: [] },
  {
    imps: [
      { project: null, name: 'web' },
      { project: 'shop', name: 'web' },
    ],
    shared: [],
  },
  {
    imps: [
      { project: null, name: 'pr--shop' },
      { project: 'shop', name: 'pr' },
      { project: null, name: 'web' },
    ],
    shared: [{ label: 'pr--shop', imps: ['pr--shop', 'shop/pr'] }],
  },
])('#collectSharedLabels finds $shared among $imps', (row) => {
  expect(collectSharedLabels(row.imps)).toStrictEqual(row.shared);
});
