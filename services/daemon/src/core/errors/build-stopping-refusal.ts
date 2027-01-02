import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';

export function buildStoppingRefusal(): Refused {
  return buildRefused('SERVICE_UNAVAILABLE', 'impd is stopping');
}
