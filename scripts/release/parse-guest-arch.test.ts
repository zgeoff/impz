import { expect, test } from 'bun:test';
import { parseGuestArch } from './parse-guest-arch.ts';

test.each([
  { arg: undefined, arch: 'x86_64' },
  { arg: 'x86_64', arch: 'x86_64' },
  { arg: 'arm64', arch: 'arm64' },
])('#parseGuestArch reads $arg as $arch', (row) => {
  expect(parseGuestArch(row.arg)).toBe(row.arch);
});

test('#parseGuestArch refuses an architecture it does not know', () => {
  expect(() => parseGuestArch('riscv64')).toThrowWithMessage(
    Error,
    'the architecture is riscv64, want x86_64 or arm64',
  );
});
