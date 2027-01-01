import type { Refused } from '../core/tables/refused';
import { ImpdError } from '../platform/errors/impd-error';

export function toRefusalError(refused: Refused): ImpdError {
  return new ImpdError(refused.code, { message: refused.message, data: refused.data });
}
