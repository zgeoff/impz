import { HOLD_LABEL, LEGACY_PRINCIPAL } from './constants';
import type { LeaseHolder, LeaseRow } from './types';

// whether the lease refuses a requested sleep or stop
export function isBlockingLease(lease: Pick<LeaseRow, 'principal' | 'label'>): boolean {
  return lease.principal !== LEGACY_PRINCIPAL && lease.label !== HOLD_LABEL;
}

export function isLiveLease(lease: Pick<LeaseRow, 'until'>, nowMs: number): boolean {
  return lease.until === null || lease.until > nowMs;
}

export function isHeldBy(
  lease: Pick<LeaseRow, 'principal'>,
  holder: Pick<LeaseHolder, 'isOwnerOf'>,
): boolean {
  return lease.principal !== LEGACY_PRINCIPAL && holder.isOwnerOf(lease.principal);
}
