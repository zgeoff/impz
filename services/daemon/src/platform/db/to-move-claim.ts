import type { MoveState } from '@impz/api';
import { toClaimKey } from './to-imp-claim';

export function toMoveClaim(claim: object | null | undefined) {
  const owner = toClaimKey(claim);

  if (owner?.feature !== 'moves') {
    return null;
  }

  const key = owner.key;
  const divider = key.indexOf('/');

  return { phase: key.slice(0, divider), identity: key.slice(divider + 1), key };
}

export function toMoveState(claim: object | null | undefined): MoveState | null {
  const phase = toMoveClaim(claim)?.phase;

  if (phase === 'starting' || phase === 'leaving') {
    return 'sending';
  }

  if (phase === 'gone') {
    return 'moved';
  }

  return phase === 'arriving' ? 'receiving' : null;
}
