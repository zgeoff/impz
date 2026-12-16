import type { GuestArch } from '@impz/api';
import { parseELFArch } from './parse-elf-arch';

// an arm64 Image carries the magic "ARM\x64" at offset 56
const ARM64_IMAGE_MAGIC_OFFSET = 56;
const ARM64_IMAGE_MAGIC = [0x41, 0x52, 0x4d, 0x64];

export function parseKernelArch(header: Uint8Array): GuestArch | null {
  const elf = parseELFArch(header);

  if (elf !== null) {
    return elf;
  }

  const isImage = ARM64_IMAGE_MAGIC.every(
    (byte, index) => header[ARM64_IMAGE_MAGIC_OFFSET + index] === byte,
  );

  return isImage ? 'arm64' : null;
}
