import { expect, test } from 'bun:test';
import { pickImpByLabel } from './pick-imp-by-label';

interface Imp {
  readonly project: string | null;
  readonly name: string;
}

test.each<{ rows: Imp[]; label: string; picked: Imp | undefined }>([
  { rows: [], label: 'pr-142--shop', picked: undefined },
  {
    rows: [{ project: 'shop', name: 'pr-142' }],
    label: 'pr-142--shop',
    picked: { project: 'shop', name: 'pr-142' },
  },
  { rows: [{ project: 'shop', name: 'pr-142' }], label: 'pr-142', picked: undefined },
  {
    rows: [{ project: null, name: 'pr-142' }],
    label: 'pr-142',
    picked: { project: null, name: 'pr-142' },
  },
  {
    rows: [
      { project: null, name: 'pr--shop' },
      { project: 'shop', name: 'pr' },
    ],
    label: 'pr--shop',
    picked: undefined,
  },
  {
    rows: [
      { project: 'shop', name: 'pr-142' },
      { project: 'blog', name: 'pr-142' },
    ],
    label: 'pr-142--blog',
    picked: { project: 'blog', name: 'pr-142' },
  },
])('#pickImpByLabel picks $picked from $rows for $label', (row) => {
  expect(pickImpByLabel(row.rows, row.label)).toStrictEqual(row.picked);
});
