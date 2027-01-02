import { RefusalError } from '../core/errors/refusal-error';
import type { ClaimToken } from '../core/rows/types';
import type { Refused } from '../core/tables/refused';

const REMOVED_CODES: ReadonlySet<string> = new Set(['CLAIM_CHANGED', 'CLAIM_ENDED', 'NOT_FOUND']);

interface ImpRemoval {
  readonly destroyImpId: (id: string, token?: ClaimToken) => Promise<Refused | null>;
}

// Removes an imp under the claim that a move put on it. An imp that is gone already, or that has no
// such claim any more, isn't the one that the move took.
export function makeRemoveClaimedImp(imps: ImpRemoval) {
  return async (id: string, token: ClaimToken): Promise<null> => {
    const refused = await imps.destroyImpId(id, token);

    // the move tries the removal again
    if (refused !== null && !REMOVED_CODES.has(refused.code)) {
      throw new RefusalError(refused);
    }

    return null;
  };
}
