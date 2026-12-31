import { ImpdError } from '../../../platform/errors/impd-error';
import type { Refused } from '../../tables/refused';

// A start that a part refused before anything of the imp changed.
export class StartRefusalError extends ImpdError {
  override name = 'StartRefusalError';

  constructor(refusal: Refused, cause?: Error) {
    super(refusal.code, { message: refusal.message, data: refusal.data, cause });
  }
}
