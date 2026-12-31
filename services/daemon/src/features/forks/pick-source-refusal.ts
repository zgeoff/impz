import type { ImpState } from '@impz/api';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';

const COPIED = ['running', 'sleeping', 'stopped', 'error'] as const;

// Why an imp in this state can't be copied, or null
export function pickSourceRefusal(state: ImpState, hasMemory: boolean): Refused | null {
  if (state === 'creating') {
    return buildRefused(
      'INVALID_STATE',
      `cannot fork an imp that is ${state} (allowed: ${COPIED.join(', ')})`,
      { state, allowed: COPIED },
    );
  }

  if (hasMemory && state !== 'running') {
    return buildRefused(
      'INVALID_STATE',
      'a fork with memory needs a running imp: start it first, or fork its disk',
      { state, allowed: ['running'] },
    );
  }

  return null;
}
