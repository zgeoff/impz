import type { GuestArch } from '@impz/api';

// An OCI config names its architecture the way Go does.
export function pickOCIGuestArch(architecture: string | undefined): GuestArch | null {
  if (architecture === 'amd64') {
    return 'x86_64';
  }

  return architecture === 'arm64' ? 'arm64' : null;
}
