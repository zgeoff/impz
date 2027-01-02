import type { GuestArch } from '@impz/api';
import { findArchMismatch } from '../../platform/arch/find-arch-mismatch';
import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';

// Refuses an image built for another architecture than the host's guests.
export function checkGuestArch(subject: string, found: GuestArch, host: GuestArch): Refused | null {
  const mismatch = findArchMismatch(subject, found, host);

  return mismatch === null ? null : buildRefused('BAD_REQUEST', mismatch);
}
