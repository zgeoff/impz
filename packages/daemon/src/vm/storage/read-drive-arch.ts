import type { GuestArch } from '@impz/api';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { parseELFArch } from './parse-elf-arch';

const ELF_HEADER_BYTES = 20;

// unsquashfs unpacks the squashfs for us; the agent is the drive's one binary that names its
// architecture, so its ELF header stands for the drive. Null when the drive or unsquashfs is no help.
export async function readDriveArch(drivePath: string): Promise<GuestArch | null> {
  try {
    const unsquashfs = Bun.spawn(['unsquashfs', '-no-progress', '-cat', drivePath, 'imp-agent'], {
      stdout: 'pipe',
      stderr: 'ignore',

      // process.env as it is now: Bun's own default is the env impd started with
      env: process.env,
    });

    const header = new Uint8Array(ELF_HEADER_BYTES);

    let filled = 0;

    for await (const chunk of unsquashfs.stdout) {
      header.set(chunk.subarray(0, ELF_HEADER_BYTES - filled), filled);

      filled += Math.min(chunk.length, ELF_HEADER_BYTES - filled);

      if (filled === ELF_HEADER_BYTES) {
        break;
      }
    }

    unsquashfs.kill();

    return parseELFArch(header.subarray(0, filled));
  } catch (error) {
    getImpdLogger('storage').warning('cannot read the architecture of {drivePath}: {error}', {
      drivePath,
      error: String(error),
    });

    return null;
  }
}
