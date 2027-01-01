import { ImpdError } from '../platform/errors/impd-error';

// The code that a caller may read, for a part that doesn't know impd's own error. Null for any other
// error, whose text is for the log alone.
export function readImpdErrorCode(error: unknown): string | null {
  return error instanceof ImpdError ? String(error.code) : null;
}
