import { expect, test } from 'bun:test';
import { buildMockELFHeader } from './build-mock-elf-header';

test('it builds a 64-bit little-endian ELF header with the machine at offset 18', () => {
  const header = buildMockELFHeader(183, 32);

  expect([...header.subarray(0, 8), ...header.subarray(18, 20)]).toStrictEqual([
    0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 183, 0,
  ]);

  expect(header).toHaveLength(32);
});
