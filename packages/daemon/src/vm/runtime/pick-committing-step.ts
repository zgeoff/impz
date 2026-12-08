import type { GuestClaim } from './wake-params';

export type CommittingStep = 'waitForGuest' | 'claimGuest';

// The step of a wake that commits the imp's row to running: the one that ends the wake. A claim
// follows the wait for the guest, and only the claim's own step commits, so the imp is not running
// while its guest holds another imp's identity.
export function pickCommittingStep(claim: Readonly<GuestClaim> | null): CommittingStep {
  return claim === null ? 'waitForGuest' : 'claimGuest';
}
