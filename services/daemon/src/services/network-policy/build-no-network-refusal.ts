import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';

export function buildNoNetworkRefusal(name: string): Refused {
  return buildRefused('NOT_FOUND', `network ${name} not found`, { kind: 'network', name });
}
