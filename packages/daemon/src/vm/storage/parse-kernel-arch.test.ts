import { expect, test } from 'bun:test';
import { buildMockELFHeader } from '../../test-utils/vm/build-mock-elf-header';
import { parseKernelArch } from './parse-kernel-arch';

test('#parseKernelArch reads x86_64 from the ELF header of a vmlinux', () => {
  const vmlinux = buildMockELFHeader(62, 4096);

  expect(parseKernelArch(vmlinux)).toBe('x86_64');
});

test('#parseKernelArch reads arm64 from the magic of an arm64 Image', () => {
  const image = new Uint8Array(4096);

  image.set([0x41, 0x52, 0x4d, 0x64], 56);

  expect(parseKernelArch(image)).toBe('arm64');
});

test('#parseKernelArch reads no architecture from a file with neither header', () => {
  expect(parseKernelArch(new TextEncoder().encode('Linux version 6.1.188 (imp@imp)\0'))).toBeNull();
});
