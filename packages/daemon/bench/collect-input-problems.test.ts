import { expect, test } from 'bun:test';
import { collectInputProblems } from './collect-input-problems';

test('#collectInputProblems accepts two real files of 2 GiB', () => {
  expect(
    collectInputProblems([
      { part: 'mem', path: '/data/mem.bin', sizeBytes: 2 * 1024 ** 3 },
      { part: 'disk', path: '/data/disk.img', sizeBytes: 3 * 1024 ** 3 },
    ]),
  ).toStrictEqual([]);
});

test.each([
  [
    'a missing file',
    { part: 'mem', path: undefined, sizeBytes: 0 },
    ['give --mem a real mem file'],
  ],
  [
    'a file under 2 GiB',
    { part: 'disk', path: '/data/disk.img', sizeBytes: 2 * 1024 ** 3 - 1 },
    [`/data/disk.img is ${String(2 * 1024 ** 3 - 1)} bytes, under 2 GiB`],
  ],
])('#collectInputProblems refuses %s', (_name, input, expected) => {
  expect(collectInputProblems([input])).toStrictEqual(expected);
});
