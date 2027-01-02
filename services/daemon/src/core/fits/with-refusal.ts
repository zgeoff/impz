import { toSettledResult } from '@zgeoff/std';
import type { Refused } from '../tables/refused';
import { toRefused } from './to-refused';

// Answers every error that has a code as a refusal, also a failed host's. Any other failure throws.
// `toError` gives a code to an error that has none of impd's.
export async function withRefusal<T>(
  work: () => Promise<T>,
  toError: (error: unknown) => unknown = (error) => error,
): Promise<T | Refused> {
  const settled = await toSettledResult(work());

  return settled.status === 'fulfilled' ? settled.value : toRefused(toError(settled.reason));
}
