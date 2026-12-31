import { isRecord } from '@zgeoff/std';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';

export function buildMissingImp(reference: string): Refused {
  return buildRefused('NOT_FOUND', `imp ${reference} not found`, { kind: 'imp', name: reference });
}

// The core knows an imp by its ID. A caller reads the name that it gave, in the same words for an
// imp that is gone, hidden or was never there.
export function nameMissingImp(refused: Refused, reference: string): Refused {
  return refused.code === 'NOT_FOUND' && isRecord(refused.data) && refused.data['kind'] === 'imp'
    ? buildMissingImp(reference)
    : refused;
}
