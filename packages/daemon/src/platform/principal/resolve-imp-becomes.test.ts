import { expect, test } from 'bun:test';
import type { ImpAttributes } from '@impz/api';
import { resolveImpBecomes } from './resolve-imp-becomes';

test.each([
  { title: 'leaves both alone', change: {}, project: 'shop', labels: { tier: 'web' } },
  {
    title: 'clears the project with null',
    change: { project: null },
    project: null,
    labels: { tier: 'web' },
  },
  {
    title: 'moves to another project',
    change: { project: 'blog' },
    project: 'blog',
    labels: { tier: 'web' },
  },
  {
    title: 'replaces the labels',
    change: { labels: { env: 'dev' } },
    project: 'shop',
    labels: { env: 'dev' },
  },
  {
    title: 'empties the labels with an empty set',
    change: { labels: {} },
    project: 'shop',
    labels: {},
  },
])('#resolveImpBecomes $title', (row) => {
  const imp: ImpAttributes = {
    id: 'imp-1',
    name: 'pr-142',
    project: 'shop',
    owner: null,
    labels: { tier: 'web' },
  };

  expect(resolveImpBecomes(imp, row.change)).toStrictEqual({
    ...imp,
    project: row.project,
    labels: row.labels,
  });
});
