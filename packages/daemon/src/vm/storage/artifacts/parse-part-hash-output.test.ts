import { expect, test } from 'bun:test';
import { parsePartHashOutput } from './parse-part-hash-output';

test('#parsePartHashOutput returns the size and digest of each file in order', () => {
  const output = `3 ${'a'.repeat(64)}\n0 ${'b'.repeat(64)}\n`;

  expect(parsePartHashOutput(output, 2)).toStrictEqual([
    { sizeBytes: 3, sha256: 'a'.repeat(64) },
    { sizeBytes: 0, sha256: 'b'.repeat(64) },
  ]);
});

test.each([
  ['a missing line', `3 ${'a'.repeat(64)}\n`],
  ['a line that is no hash', `3 ${'a'.repeat(64)}\nsha256sum: /two: No such file\n`],
])('#parsePartHashOutput refuses %s', (_name, output) => {
  expect(() => parsePartHashOutput(output, 2)).toThrowWithMessage(Error, /the hash child printed/u);
});
