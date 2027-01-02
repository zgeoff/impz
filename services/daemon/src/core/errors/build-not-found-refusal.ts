import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import type { ResourceKind } from './build-not-found-error';

export function buildNotFoundRefusal(kind: ResourceKind, name: string): Refused {
  return buildRefused('NOT_FOUND', `${kind} ${name} not found`, { kind, name });
}
