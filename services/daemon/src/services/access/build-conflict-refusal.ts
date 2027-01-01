import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';

export function buildConflictRefusal(
  kind: 'token' | 'ssh-key' | 'secret',
  name: string,
  message: string,
): Refused {
  return buildRefused('CONFLICT', message, { kind, name });
}
