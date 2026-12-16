import { expect, test } from 'bun:test';
import { buildMockELFHeader } from '../../test-utils/vm/build-mock-elf-header';
import { parseELFArch } from './parse-elf-arch';

test.each([
  ['x86_64', 62],
  ['arm64', 183],
] as const)('#parseELFArch reads %s from e_machine %i', (arch, machine) => {
  expect(parseELFArch(buildMockELFHeader(machine))).toBe(arch);
});

test('#parseELFArch reads no architecture from a machine it does not run', () => {
  expect(parseELFArch(buildMockELFHeader(243))).toBeNull();
});

test('#parseELFArch reads no architecture from a file that is not ELF', () => {
  expect(parseELFArch(new TextEncoder().encode('#!/bin/sh\nexit 0\n and more bytes'))).toBeNull();
});

test('#parseELFArch reads no architecture from a header cut short', () => {
  expect(parseELFArch(buildMockELFHeader(62).subarray(0, 10))).toBeNull();
});

test('#parseELFArch reads no architecture from a 32-bit ELF', () => {
  const header = buildMockELFHeader(62);

  header[4] = 1;

  expect(parseELFArch(header)).toBeNull();
});
