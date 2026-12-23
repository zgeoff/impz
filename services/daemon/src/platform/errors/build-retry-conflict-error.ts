import { ImpdError } from './impd-error';

// It tells a caller nothing of the earlier work, which the caller may no longer read
export function buildRetryConflictError(retryKey: string): ImpdError<'CONFLICT'> {
  return new ImpdError('CONFLICT', {
    message: `the retry key ${retryKey} was used before, with other input or for an imp that you can no longer read`,
    data: { kind: 'operation', name: retryKey },
  });
}
