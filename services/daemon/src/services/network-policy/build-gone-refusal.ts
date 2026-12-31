import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';

export function buildGoneRefusal(): Refused {
  return buildRefused('NOT_FOUND', 'The imp no longer exists.');
}
