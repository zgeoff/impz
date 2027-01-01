import type { Principal } from '../../../platform/caller/types';
import type { Revocations } from './revocations';

// aborts once anything that the principal came from is removed; null when nothing can end it
export function readEndSignal(
  revocations: Pick<Revocations, 'readSignal'>,
  principal: Readonly<Pick<Principal, 'revokedBy'>>,
): AbortSignal | null {
  const signals = principal.revokedBy
    .map((id) => revocations.readSignal(id))
    .filter((signal) => signal !== null);

  return signals.length === 0 ? null : AbortSignal.any(signals);
}
