import { isRecord } from '@zgeoff/std';
import { isDiskFullError } from '../../vm/storage/disk-full-error';

export type EarlyHistoryFailure =
  | { readonly kind: 'refused'; readonly error: unknown }
  | { readonly kind: 'discarded' };

// A lack of room refuses the move before the stop, since the same history after it would fail the
// same way. Any other failure, such as a checkpoint that a delete or a restore took away under the
// read, leaves the history to the seal, which writes it with the imp held.
export function pickEarlyHistoryFailure(error: unknown): EarlyHistoryFailure {
  return isRoomFailure(error) ? { kind: 'refused', error } : { kind: 'discarded' };
}

const ROOM_CODES = new Set(['ENOSPC', 'EDQUOT']);

// what a subprocess such as cp or zfs prints for the same two errors, with no code to read
const ROOM_MESSAGES = ['No space left on device', 'Disk quota exceeded', 'out of space'];

function isRoomFailure(error: unknown): boolean {
  if (isDiskFullError(error)) {
    return true;
  }

  if (!(error instanceof Error)) {
    return false;
  }

  const code = isRecord(error) ? error['code'] : undefined;

  if (typeof code === 'string' && ROOM_CODES.has(code)) {
    return true;
  }

  if (ROOM_MESSAGES.some((message) => error.message.includes(message))) {
    return true;
  }

  return isRoomFailure(error.cause);
}
