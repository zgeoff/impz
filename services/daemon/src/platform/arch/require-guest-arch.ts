import type { GuestArch } from '@impz/api';
import { ImpdError } from '../errors/impd-error';
import { findArchMismatch } from './find-arch-mismatch';

// For a part that the host's own start needs, such as its kernel
export function requireGuestArch(subject: string, found: GuestArch, host: GuestArch): void {
  const mismatch = findArchMismatch(subject, found, host);

  if (mismatch !== null) {
    throw new ImpdError('BAD_REQUEST', { message: mismatch });
  }
}
