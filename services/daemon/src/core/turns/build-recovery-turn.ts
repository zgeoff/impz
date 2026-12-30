import { toExactOptional } from '@zgeoff/std';
import { REMOVE_KIND } from '../../platform/db/read-open-removals';
import type { ClaimToken } from '../../platform/db/types';

export function buildRecoveryTurn(kind: string, id: string, token?: ClaimToken) {
  return kind === REMOVE_KIND
    ? { removal: 'internal' as const, resumeRemovalId: id }
    : toExactOptional({ token });
}
