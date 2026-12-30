import type { ServiceStatus } from '@impz/agent-protocol';
import type { PendingAddress } from './types';

export type Settlement = 'drop' | 'keep' | 'put back';

export function pickServiceAddressSettlement(
  pending: Readonly<Pick<PendingAddress, 'attempt' | 'kind'>>,
  found: Readonly<Pick<ServiceStatus, 'def'>> | undefined,
): Settlement {
  if (found === undefined) {
    return 'drop';
  }

  const def = found.def;

  if (pending.kind === 'remove' || def === undefined) {
    return 'put back';
  }

  return def.addressAttempt === pending.attempt ? 'keep' : 'put back';
}
