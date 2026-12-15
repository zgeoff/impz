import { expect, test } from 'bun:test';
import { collectDeltaRuns } from './collect-delta-runs';

// Each row gives pages of 4 KiB, each filled with the byte its entry names; 4 pages make 16 KiB.
test.each([
  ['no change', [1, 1, 1, 1, 1, 1, 1, 1], [1, 1, 1, 1, 1, 1, 1, 1], []],
  [
    'one changed page as its whole 16 KiB',
    [1, 2, 1, 1, 1, 1, 1, 1],
    [1, 1, 1, 1, 1, 1, 1, 1],
    [{ offset: 0, length: 16_384, kind: 'data' }],
  ],
  [
    'one page that became zeros among data as its whole 16 KiB of data',
    [1, 1, 1, 1, 1, 0, 1, 1],
    [1, 1, 1, 1, 1, 1, 1, 1],
    [{ offset: 16_384, length: 16_384, kind: 'data' }],
  ],
  [
    'changed pages in two 16 KiB blocks side by side as one run',
    [1, 1, 1, 2, 2, 1, 1, 1],
    [1, 1, 1, 1, 1, 1, 1, 1],
    [{ offset: 0, length: 32_768, kind: 'data' }],
  ],
  [
    '16 KiB that became zeros beside 16 KiB that changed data',
    [0, 0, 0, 0, 2, 1, 1, 1],
    [1, 1, 1, 1, 1, 1, 1, 1],
    [
      { offset: 0, length: 16_384, kind: 'zero' },
      { offset: 16_384, length: 16_384, kind: 'data' },
    ],
  ],
  [
    'changes split by an unchanged 16 KiB',
    [3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 3],
    [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
    [
      { offset: 0, length: 16_384, kind: 'data' },
      { offset: 32_768, length: 16_384, kind: 'data' },
    ],
  ],
  [
    'a change in a short last 8 KiB as that 8 KiB',
    [1, 1, 1, 1, 1, 4],
    [1, 1, 1, 1, 1, 1],
    [{ offset: 16_384, length: 8192, kind: 'data' }],
  ],
] as const)('#collectDeltaRuns finds %s', (_, wanted, present, expected) => {
  const wantedPages = Buffer.concat(wanted.map((fill) => Buffer.alloc(4096, fill)));
  const presentPages = Buffer.concat(present.map((fill) => Buffer.alloc(4096, fill)));
  const runs = collectDeltaRuns(wantedPages, presentPages, wanted.length * 4096);

  expect(runs).toStrictEqual([...expected]);
});
