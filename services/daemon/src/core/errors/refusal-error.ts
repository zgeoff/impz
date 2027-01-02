import { ImpdError } from '../../platform/errors/impd-error';
import type { Refused } from '../tables/refused';

// Work that has nobody to answer, such as a step of a stored operation, ends in a refusal only by a
// throw. The work records the code, and whoever waits for it in this process answers with the
// refusal itself.
export class RefusalError extends ImpdError {
  override name = 'RefusalError';

  readonly refusal: Refused;

  constructor(refusal: Refused) {
    super(refusal.code, { message: refusal.message, data: refusal.data });

    this.refusal = refusal;
  }
}
