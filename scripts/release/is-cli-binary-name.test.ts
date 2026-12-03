import { expect, test } from 'bun:test';
import { isCLIBinaryName } from './is-cli-binary-name.ts';

test('#isCLIBinaryName accepts a CLI binary', () => {
  expect(isCLIBinaryName('impz-linux-x64')).toBe(true);
});

test('#isCLIBinaryName rejects a kernel and the sums file', () => {
  expect([isCLIBinaryName('vmlinux'), isCLIBinaryName('SHA256SUMS')]).toStrictEqual([false, false]);
});
