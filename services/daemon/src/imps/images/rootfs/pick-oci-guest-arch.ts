import type { GuestArch } from '@impz/api';

// An OCI config names its architecture the way Go does. Null for one impd does not boot.
export function pickOCIGuestArch(architecture: string): GuestArch | null {
  if (architecture === 'amd64') {
    return 'x86_64';
  }

  return architecture === 'arm64' ? 'arm64' : null;
}
