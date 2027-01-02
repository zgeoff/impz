import { isRecord } from '@zgeoff/std';
import { isDiskFullError } from './is-disk-full-error';

const ROOM_CODES = new Set(['ENOSPC', 'EDQUOT']);

// A subprocess such as cp or zfs prints these diagnostics without the filesystem error code.
const ROOM_MESSAGES = ['No space left on device', 'Disk quota exceeded', 'out of space'];

export function isRoomFailure(error: unknown): boolean {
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
