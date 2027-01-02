import type { ImpState } from '@impz/api';
import type { Refused } from '../tables/refused';
import { buildInvalidStateRefusal } from './build-invalid-state-refusal';
import { canTransition, collectStatesLeadingTo } from './require-transition';

// refuses work that the state of the imp has no way for
export function checkTransition(from: ImpState, to: ImpState, action: string): Refused | null {
  return canTransition(from, to)
    ? null
    : buildInvalidStateRefusal(from, collectStatesLeadingTo(to), action);
}
