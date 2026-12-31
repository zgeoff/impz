import { toSettledResult } from '@zgeoff/std';
import type { Refused } from '../tables/refused';
import { toRefused } from './to-refused';

// Runs a rule that throws what it refuses, and answers with the refusal. Any other failure throws.
export async function withRefusal<T>(
  work: () => Promise<T>,
  showError: (error: unknown) => unknown = (error) => error,
): Promise<T | Refused> {
  const settled = await toSettledResult(work());

  return settled.status === 'fulfilled' ? settled.value : toRefused(showError(settled.reason));
}
