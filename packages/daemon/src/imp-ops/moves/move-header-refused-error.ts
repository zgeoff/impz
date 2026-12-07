import { MoveRequestError } from './move-request-error';

// A header the target refuses before it writes anything. The ticket stays unused, so a corrected
// stream can use it.
export class MoveHeaderRefusedError extends MoveRequestError {
  override name = 'MoveHeaderRefusedError';
}
