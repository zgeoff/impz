import type { ClaimToken } from '../platform/db/types';
import { ImpdError } from '../platform/errors/impd-error';

const REMOVED_CODES: ReadonlySet<string> = new Set(['CLAIM_CHANGED', 'CLAIM_ENDED', 'NOT_FOUND']);

interface ImpRemoval {
  readonly destroyImpId: (id: string, token?: ClaimToken) => Promise<void>;
}

// Removes an imp under the claim that a move put on it. An imp that is gone already, or that has no
// such claim any more, isn't the one that the move took.
export function makeRemoveClaimedImp(imps: ImpRemoval) {
  return async (id: string, token: ClaimToken): Promise<null> => {
    try {
      await imps.destroyImpId(id, token);
    } catch (error) {
      if (!(error instanceof ImpdError) || !REMOVED_CODES.has(String(error.code))) {
        throw error;
      }
    }

    return null;
  };
}
