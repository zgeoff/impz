import type { GuestArch } from '@impz/api';
import { ImageError } from './image-error';

// Refuses an image built for another architecture than the host's guests.
export function requireHostArch(subject: string, found: GuestArch, host: GuestArch): void {
  if (found !== host) {
    throw new ImageError('BAD_REQUEST', {
      message: `${subject} is for ${found}, and this host boots ${host} guests`,
    });
  }
}
