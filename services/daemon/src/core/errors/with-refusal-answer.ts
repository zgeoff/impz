import { toSettledResult } from '@zgeoff/std';
import type { Refused } from '../tables/refused';
import { RefusalError } from './refusal-error';

// Runs work that refuses by a throw from deep inside it, and answers with that very refusal. A
// failed host and a bug still throw.
export async function withRefusalAnswer<T>(work: () => Promise<T>): Promise<T | Refused> {
  const settled = await toSettledResult(Promise.try(work));

  if (settled.status === 'fulfilled') {
    return settled.value;
  }

  if (settled.reason instanceof RefusalError) {
    return settled.reason.refusal;
  }

  throw settled.reason;
}
