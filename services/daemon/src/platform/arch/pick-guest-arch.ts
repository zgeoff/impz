import type { GuestArch } from '@impz/api';

// Node's name for the CPU the process runs on, such as process.arch.
export function pickGuestArch(nodeArch: string): GuestArch | null {
  if (nodeArch === 'x64') {
    return 'x86_64';
  }

  return nodeArch === 'arm64' ? 'arm64' : null;
}
