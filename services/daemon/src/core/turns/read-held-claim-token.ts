import { HOLD, recordTurns } from './constants';
import type { HeldRecord } from './types';

export function readHeldClaimToken(imp: HeldRecord) {
  const turn = recordTurns.get(imp[HOLD]);

  return turn?.owns(imp.id) === true ? turn.claimToken : undefined;
}
