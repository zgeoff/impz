import type { GuestArch } from '@impz/api';
import { ImpdError } from '../errors/impd-error';

// Refuses a part built for another architecture than the host's guests.
export function requireGuestArch(subject: string, found: GuestArch, host: GuestArch): void {
  if (found !== host) {
    throw new ImpdError('BAD_REQUEST', {
      message: `${subject} is for ${found}, and this host boots ${host} guests`,
    });
  }
}
