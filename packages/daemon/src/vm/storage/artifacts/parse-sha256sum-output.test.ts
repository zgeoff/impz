import { expect, test } from 'bun:test';
import { parseSha256sumOutput } from './parse-sha256sum-output';

test('#parseSha256sumOutput returns the digests in file order', () => {
  const output = `${'a'.repeat(64)}  /one/disk.ext4\n${'b'.repeat(64)}  /two/disk.ext4\n`;

  expect(parseSha256sumOutput(output, 2)).toStrictEqual(['a'.repeat(64), 'b'.repeat(64)]);
});

test.each([
  ['a missing line', `${'a'.repeat(64)}  /one/disk.ext4\n`],
  ['a line that is no digest', `${'a'.repeat(64)}  /one\nsha256sum: /two: No such file\n`],
])('#parseSha256sumOutput refuses %s', (_name, output) => {
  expect(() => parseSha256sumOutput(output, 2)).toThrowWithMessage(Error, /sha256sum printed/u);
});
