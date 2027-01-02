import type { GuestArch } from '@impz/api';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';

// Refuses an image built for another architecture than the host's guests.
export function checkHostArch(subject: string, found: GuestArch, host: GuestArch): Refused | null {
  return found === host
    ? null
    : buildRefused('BAD_REQUEST', `${subject} is for ${found}, and this host boots ${host} guests`);
}
