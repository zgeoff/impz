import type { GuestArch } from '@impz/api';
import { parseELFArch } from './parse-elf-arch';
import type { SpawnUnsquashfs } from './types';

// unsquashfs unpacks the squashfs for us; the agent is the drive's one binary that names its
// architecture, so its ELF header stands for the drive. Throws when it cannot read one, because a
// drive of unknown architecture must not boot.
export async function readDriveArch(spawn: SpawnUnsquashfs, drivePath: string): Promise<GuestArch> {
  const header = await readAgentHeader(spawn, drivePath);

  const arch = parseELFArch(header);

  if (arch === null) {
    throw new Error(`system drive ${drivePath} holds no /imp-agent that names an architecture`);
  }

  return arch;
}

const ELF_HEADER_BYTES = 20;

async function readAgentHeader(spawn: SpawnUnsquashfs, drivePath: string): Promise<Uint8Array> {
  try {
    const unsquashfs = spawn(['unsquashfs', '-no-progress', '-cat', drivePath, 'imp-agent'], {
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

    return header.subarray(0, filled);
  } catch (error) {
    throw new Error(`cannot read the architecture of system drive ${drivePath} with unsquashfs`, {
      cause: error,
    });
  }
}
