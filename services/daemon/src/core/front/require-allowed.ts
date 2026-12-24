import { ImpdError } from '../../platform/errors/impd-error';
import { RefusedError } from '../../platform/errors/refused-error';
import { isRefused } from '../is-refused';
import type { Refused } from '../types';

// Throws a refusal as the API's error. One that began as impd's own error is thrown as that error.
export function requireAllowed<T>(result: T | Refused): T {
  if (!isRefused(result)) {
    return result;
  }

  throw result.cause instanceof ImpdError ? result.cause : new RefusedError(result);
}
