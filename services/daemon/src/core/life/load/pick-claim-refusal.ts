import type { SlotLease } from '../../../platform/db/slot-lease';
import type { GuestClaim } from '../../../vm/runtime/wake-params';

// Why a wake is refused before it queues: its lease does not match what the wake does with the
// guest. The memory holds another imp's identity, so a claim needs a lease that keeps the network
// closed until the claim is done, and a wake with no claim must not find one.
export function pickClaimRefusal(
  claim: Readonly<GuestClaim> | null,
  lease: Pick<SlotLease, 'state' | 'slot'>,
): string | null {
  if (claim !== null && lease.state !== 'claiming') {
    return `a wake with a claim needs a claiming lease, and the lease of slot ${String(lease.slot)} is ${lease.state}`;
  }

  if (claim === null && lease.state === 'claiming') {
    return `a wake with no claim cannot attach to the claiming lease of slot ${String(lease.slot)}`;
  }

  return null;
}
