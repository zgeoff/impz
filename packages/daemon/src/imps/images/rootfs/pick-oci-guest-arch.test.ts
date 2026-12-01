import { expect, test } from 'bun:test';
import { pickOCIGuestArch } from './pick-oci-guest-arch';

test.each([
  ['amd64', 'x86_64'],
  ['arm64', 'arm64'],
  ['riscv64', null],
  [undefined, null],
] as const)('#pickOCIGuestArch maps the OCI architecture %p to %p', (architecture, expected) => {
  expect(pickOCIGuestArch(architecture)).toBe(expected);
});
