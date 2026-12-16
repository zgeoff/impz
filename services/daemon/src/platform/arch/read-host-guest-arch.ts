import type { GuestArch } from '@impz/api';
import { pickGuestArch } from './pick-guest-arch';

export function readHostGuestArch(): GuestArch {
  const arch = pickGuestArch(process.arch);

  if (arch === null) {
    throw new Error(`impd boots guests on x64 and arm64 hosts, not ${process.arch}`);
  }

  return arch;
}
