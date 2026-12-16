import { callImpd } from './call-impd';
import { ImpdCallError } from './impd-call-error';

// Returns null when impd answers NOT_FOUND, for a read or a delete of something that is gone.
export async function readIfPresent<Result>(
  procedure: string,
  call: () => Promise<Result>,
): Promise<Result | null> {
  try {
    return await callImpd(procedure, call);
  } catch (error) {
    if (error instanceof ImpdCallError && error.code === 'NOT_FOUND') {
      return null;
    }

    throw error;
  }
}
