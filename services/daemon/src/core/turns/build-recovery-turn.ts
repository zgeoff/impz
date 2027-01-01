import { toExactOptional } from '@zgeoff/std';
import type { ClaimToken } from '../../platform/db/types';
import { REMOVE_KIND } from '../life/remove/read-open-removals';

export function buildRecoveryTurn(kind: string, id: string, token?: ClaimToken) {
  return kind === REMOVE_KIND
    ? { removal: 'internal' as const, resumeRemovalId: id }
    : toExactOptional({ token });
}
