import { toRefusalError } from '../../api/to-refusal-error';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';

// for a test that needs the answer, and can't go on with a refusal
export function requireAnswer<T>(answer: T | Refused): T {
  if (isRefused(answer)) {
    throw toRefusalError(answer);
  }

  return answer;
}
