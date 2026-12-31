import { match } from 'ts-pattern';
import type { GuestClaim } from '../../../vm/runtime/wake-params';

export type CommittingStep = 'waitForGuest' | 'claimGuest' | 'none';

// The step of a wake that commits the imp's row to running: the one that ends the wake. A claim
// follows the wait for the guest, and only the claim's own step commits, so the imp is not running
// while its guest holds another imp's identity. A template restore's caller commits the row.
export function pickCommittingStep(claim: Readonly<GuestClaim> | null): CommittingStep {
  if (claim === null) {
    return 'waitForGuest';
  }

  return match(claim)
    .with({ kind: 'reidentify' }, () => 'claimGuest' as const)
    .with({ kind: 'template' }, () => 'none' as const)
    .exhaustive();
}
