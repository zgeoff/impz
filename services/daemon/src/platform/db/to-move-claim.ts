import type { MoveState } from '@impz/api';
import { toClaimKey } from './to-imp-claim';

export function toMoveClaim(claim: object | null | undefined) {
  const owner = toClaimKey(claim);

  if (owner?.feature !== 'moves') {
    return null;
  }

  return toMoveClaimKey(owner.key);
}

export function toMoveClaimKey(key: string) {
  const divider = key.indexOf('/');
  const phase = key.slice(0, divider);
  const identity = key.slice(divider + 1);

  return { phase, identity, key };
}

export function toMoveState(claim: object | null | undefined): MoveState | null {
  const phase = toMoveClaim(claim)?.phase;

  if (
    phase === 'starting' ||
    phase === 'starting-ticket' ||
    phase === 'leaving' ||
    phase === 'orphan-start'
  ) {
    return 'sending';
  }

  if (phase === 'gone' || phase === 'uncertain') {
    return 'moved';
  }

  return phase === 'arriving' || phase === 'orphan-arrival' ? 'receiving' : null;
}
