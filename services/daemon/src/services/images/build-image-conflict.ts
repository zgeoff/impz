import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';

export function buildImageConflict(name: string, message: string): Refused {
  return buildRefused('CONFLICT', message, { kind: 'image', name });
}
