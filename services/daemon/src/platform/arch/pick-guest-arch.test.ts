import { expect, test } from 'bun:test';
import { pickGuestArch } from './pick-guest-arch';

test.each([
  ['x64', 'x86_64'],
  ['arm64', 'arm64'],
  ['riscv64', null],
  ['ia32', null],
] as const)('#pickGuestArch maps the node arch %s to %p', (nodeArch, expected) => {
  expect(pickGuestArch(nodeArch)).toBe(expected);
});
