import { ImpdError } from '../../platform/errors/impd-error';
import type { Refused } from '../tables/refused';

// A refusal from deep inside some work, which ends the work by a throw so that each layer above
// cleans up. Whoever asked for the work gets the refusal itself as the answer. Work that has nobody
// to answer, such as a step of a stored operation, records its code.
export class RefusalError extends ImpdError {
  override name = 'RefusalError';

  readonly refusal: Refused;

  constructor(refusal: Refused, cause?: unknown) {
    super(refusal.code, { message: refusal.message, data: refusal.data, cause });

    this.refusal = refusal;
  }
}
