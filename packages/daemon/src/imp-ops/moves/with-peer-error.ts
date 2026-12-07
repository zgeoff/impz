import { getErrorMessage } from '@impz/shared';
import { ImpdError } from '../../platform/errors/impd-error';

// Runs a call to the target, and gives a failure of any kind but impd's own a 502
export async function withPeerError<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof ImpdError) {
      throw error;
    }

    throw new ImpdError('BAD_GATEWAY', { message: getErrorMessage(error), cause: error });
  }
}
