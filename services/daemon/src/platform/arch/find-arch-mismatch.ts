import type { GuestArch } from '@impz/api';

// Says why a part built for another architecture than the host's guests can't be used.
export function findArchMismatch(
  subject: string,
  found: GuestArch,
  host: GuestArch,
): string | null {
  return found === host ? null : `${subject} is for ${found}, and this host boots ${host} guests`;
}
