import type { ImpdError } from '../../platform/errors/impd-error';
import { isDiskFullError } from '../../vm/storage/disk-full-error';

export type EarlyHistoryFailure =
  | { readonly kind: 'refused'; readonly error: ImpdError<'DISK_FULL'> }
  | { readonly kind: 'discarded' };

// A lack of room refuses the move before the stop, since the same history after it would fail the
// same way. Any other failure, such as a checkpoint that a delete or a restore took away under the
// read, leaves the history to the seal, which writes it with the imp held.
export function pickEarlyHistoryFailure(error: unknown): EarlyHistoryFailure {
  return isDiskFullError(error) ? { kind: 'refused', error } : { kind: 'discarded' };
}
