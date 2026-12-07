import { expect, test } from 'bun:test';
import type { AccessGrant, ImpAttributes } from '@impz/api';
import { pickReachedImpIds } from './pick-reached-imp-ids';

function setupTest() {
  const imps: ImpAttributes[] = [
    { id: 'a', name: 'pr-142', project: 'shop', owner: null, labels: {} },
    { id: 'b', name: 'pr-142', project: null, owner: null, labels: {} },
    { id: 'c', name: 'pr-9', project: 'blog', owner: null, labels: {} },
  ];

  return { imps, pickIds: (grants: readonly AccessGrant[]) => pickReachedImpIds(grants, imps) };
}

test.each<{ title: string; grants: AccessGrant[]; ids: string[] }>([
  {
    title: 'a manage grant on a project, which reaches its imps only',
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
    ids: ['a'],
  },
  {
    title: 'names with no project, which reach only imps in no project',
    grants: [{ scope: 'manage', on: { names: ['pr-*'] } }],
    ids: ['b'],
  },
  {
    title: 'a project and names, which reach the matching imps of that project',
    grants: [{ scope: 'manage', on: { projects: ['shop'], names: ['pr-*'] } }],
    ids: ['a'],
  },
  {
    title: 'a grant whose names miss and a second grant on a project',
    grants: [
      { scope: 'manage', on: { projects: ['shop'], names: ['zz-*'] } },
      { scope: 'manage', on: { projects: ['blog'] } },
    ],
    ids: ['c'],
  },
  {
    title: 'a grant below manage, which reaches nothing',
    grants: [{ scope: 'exec', on: { projects: ['shop'] } }],
    ids: [],
  },
  {
    title: 'a manage grant on all, which reaches nothing',
    grants: [{ scope: 'manage', on: 'all' }],
    ids: [],
  },
])('#pickReachedImpIds picks the imps for $title', (row) => {
  const ctx = setupTest();

  expect(ctx.pickIds(row.grants)).toStrictEqual(row.ids);
});
