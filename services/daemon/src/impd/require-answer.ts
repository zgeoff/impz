import { toRefusalError } from '../api/to-refusal-error';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';

// for the code that reads a refusal as an error that is thrown
export function requireAnswer<T>(answer: T | Refused): T {
  if (isRefused(answer)) {
    throw toRefusalError(answer);
  }

  return answer;
}
