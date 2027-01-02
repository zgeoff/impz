import { isImpdError } from '../../platform/errors/impd-error';
import type { ImpdError } from '../../platform/errors/impd-error';

export function isDiskFullError(error: unknown): error is ImpdError<'DISK_FULL'> {
  return isImpdError(error, 'DISK_FULL');
}
