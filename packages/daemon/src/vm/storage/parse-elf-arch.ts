import type { GuestArch } from '@impz/api';

const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46];
const ELF_CLASS_64 = 2;
const ELF_LITTLE_ENDIAN = 1;
const E_MACHINE_OFFSET = 18;
const E_MACHINE_X86_64 = 62;
const E_MACHINE_AARCH64 = 183;

// The first 20 bytes of a file hold the ELF header up to e_machine.
export function parseELFArch(header: Uint8Array): GuestArch | null {
  if (
    header.length < E_MACHINE_OFFSET + 2 ||
    !ELF_MAGIC.every((byte, index) => header[index] === byte)
  ) {
    return null;
  }

  if (header[4] !== ELF_CLASS_64 || header[5] !== ELF_LITTLE_ENDIAN) {
    return null;
  }

  const machine = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint16(
    E_MACHINE_OFFSET,
    true,
  );

  if (machine === E_MACHINE_X86_64) {
    return 'x86_64';
  }

  return machine === E_MACHINE_AARCH64 ? 'arm64' : null;
}
