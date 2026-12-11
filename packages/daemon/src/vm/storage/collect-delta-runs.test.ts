import { expect, test } from 'bun:test';
import { collectDeltaRuns } from './collect-delta-runs';

// Each row gives 4 pages of 4 KiB, each filled with the byte its entry names.
test.each([
  ['no change', [1, 1, 1, 1], [1, 1, 1, 1], []],
  [
    'two changed data pages side by side',
    [1, 2, 2, 1],
    [1, 1, 1, 1],
    [{ offset: 4096, length: 8192, kind: 'data' }],
  ],
  [
    'a page that became zeros beside one that changed data',
    [0, 2, 1, 1],
    [1, 1, 1, 1],
    [
      { offset: 0, length: 4096, kind: 'zero' },
      { offset: 4096, length: 4096, kind: 'data' },
    ],
  ],
  [
    'changes split by an unchanged page',
    [3, 1, 3, 1],
    [1, 1, 1, 1],
    [
      { offset: 0, length: 4096, kind: 'data' },
      { offset: 8192, length: 4096, kind: 'data' },
    ],
  ],
] as const)('#collectDeltaRuns finds %s', (_, wanted, present, expected) => {
  const wantedPages = Buffer.concat(wanted.map((fill) => Buffer.alloc(4096, fill)));
  const presentPages = Buffer.concat(present.map((fill) => Buffer.alloc(4096, fill)));
  const runs = collectDeltaRuns(wantedPages, presentPages, 4 * 4096);

  expect(runs).toStrictEqual([...expected]);
});
