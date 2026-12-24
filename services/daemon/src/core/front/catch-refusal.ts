import { ImpdError } from '../../platform/errors/impd-error';
import type { Refused } from '../types';
import { RollbackError } from './create-transactions';

// Runs work that throws impd's errors, and returns each as a refusal. Any other error is a fault, and
// goes on.
export async function catchRefusal<T>(work: () => Promise<T>): Promise<T | Refused> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof RollbackError) {
      return error.refused;
    }

    if (!(error instanceof ImpdError)) {
      throw error;
    }

    return {
      kind: 'refused',
      code: String(error.code),
      message: error.message,
      data: error.data,
      cause: error,
    };
  }
}
