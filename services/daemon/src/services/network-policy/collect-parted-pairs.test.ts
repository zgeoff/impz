import { expect, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../../core/tables/types';
import { collectPartedPairs } from './collect-parted-pairs';

test.each([
  {
    title: 'pairs an imp that leaves with each imp that stays',
    memberships: [
      { impID: toTagged<ImpID>('web'), network_id: 'lab' },
      { impID: toTagged<ImpID>('db'), network_id: 'lab' },
      { impID: toTagged<ImpID>('api'), network_id: 'lab' },
    ],
    leaving: [toTagged<ImpID>('db')],
    pairs: ['api db', 'db web'],
  },
  {
    title: 'names each pair once when every imp leaves',
    memberships: [
      { impID: toTagged<ImpID>('web'), network_id: 'lab' },
      { impID: toTagged<ImpID>('db'), network_id: 'lab' },
      { impID: toTagged<ImpID>('api'), network_id: 'lab' },
    ],
    leaving: [toTagged<ImpID>('web'), toTagged<ImpID>('db'), toTagged<ImpID>('api')],
    pairs: ['api db', 'api web', 'db web'],
  },
  {
    title: 'leaves out a pair that shares another network',
    memberships: [
      { impID: toTagged<ImpID>('web'), network_id: 'lab' },
      { impID: toTagged<ImpID>('db'), network_id: 'lab' },
      { impID: toTagged<ImpID>('api'), network_id: 'lab' },
      { impID: toTagged<ImpID>('web'), network_id: 'ops' },
      { impID: toTagged<ImpID>('db'), network_id: 'ops' },
      { impID: toTagged<ImpID>('api'), network_id: 'shop' },
    ],
    leaving: [toTagged<ImpID>('db')],
    pairs: ['api db'],
  },
  {
    title: 'names no pair for an imp that is not on the network',
    memberships: [{ impID: toTagged<ImpID>('web'), network_id: 'lab' }],
    leaving: [toTagged<ImpID>('db')],
    pairs: [],
  },
])('it $title', (row) => {
  const pairs = collectPartedPairs(row.memberships, { networkID: 'lab', impIDs: row.leaving });

  expect(pairs.map((pair) => pair.join(' '))).toStrictEqual([...row.pairs]);
});
