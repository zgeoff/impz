import type { Refused } from '../../core/types';
import { ImpdError } from './impd-error';

// A refusal of the core or of a feature, on its way out through code that throws.
export class RefusedError extends ImpdError {
  override name = 'RefusedError';

  readonly refused: Refused;

  constructor(refused: Refused) {
    super(refused.code, {
      message: refused.message,
      data: refused.data,
      cause: refused.cause,
    });

    this.refused = refused;
  }
}
