import type { MoveState } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import { buildRefused } from '../tables/refused';
import type { Claim, ClaimToken } from './claim';

export function buildMoveClaim(mark: MoveState, ticket: string): Claim {
  const handed = mark === 'moved';

  return {
    token: toTagged<ClaimToken>(`moves/${mark}/${ticket}`),
    ownerMay: handed ? 'remove' : 'keep',
    isHidden: mark !== 'sending',
    refusal: handed
      ? buildRefused('MOVED', 'Another host owns this imp. Use the destination host.')
      : buildRefused('MOVING', 'This imp is moving. Wait for the move to finish.'),
  };
}
