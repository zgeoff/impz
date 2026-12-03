// The first bytes of a little-endian 64-bit ELF file for one machine, such as 62 for x86_64 and
// 183 for aarch64.
export function buildMockELFHeader(machine: number, bytes = 64): Uint8Array {
  const header = new Uint8Array(bytes);

  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);

  new DataView(header.buffer).setUint16(18, machine, true);

  return header;
}
