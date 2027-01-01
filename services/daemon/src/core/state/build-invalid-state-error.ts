import type { ImpState } from '@impz/api';
import { ImpdError } from '../../platform/errors/impd-error';

export function buildInvalidStateError(
  state: ImpState,
  allowed: readonly ImpState[],
  action: string,
): ImpdError {
  return new ImpdError('INVALID_STATE', {
    message: `cannot ${action} an imp that is ${state} (allowed: ${allowed.join(', ')})`,
    data: { state, allowed: [...allowed] },
  });
}
