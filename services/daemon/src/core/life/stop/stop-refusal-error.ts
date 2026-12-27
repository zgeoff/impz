import { ImpdError } from '../../../platform/errors/impd-error';
import type { Refused } from '../../tables/refused';

export class StopRefusalError extends ImpdError {
  override name = 'StopRefusalError';

  readonly refusal: Refused;

  constructor(refusal: Refused) {
    super(refusal.code, { message: refusal.message, data: refusal.data });

    this.refusal = refusal;
  }
}
