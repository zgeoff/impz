import type { Refused } from '../core/tables/refused';
import { ImpdError } from '../platform/errors/impd-error';

// for the older code of a create, which reads a refusal as an error that is thrown
export function requireAccepted(refused: Refused | null): void {
  if (refused !== null) {
    throw new ImpdError(refused.code, { message: refused.message, data: refused.data });
  }
}
