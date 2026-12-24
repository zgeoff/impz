import type { Lease, LeaseSummary } from '@impz/api';
import type { Caller } from '../../core/types';
import { isHeldBy } from './is-blocking-lease';
import type { LeaseRow } from './types';

export function toApiLease(name: string, lease: LeaseRow): Lease {
  return {
    name,
    owner: { principal: lease.principal, display: lease.display, label: lease.label },
    until: lease.until === null ? null : new Date(lease.until),
  };
}

// A caller sees its own leases, and a host manager sees every one.
export function isLeaseVisible(caller: Caller | null, lease: LeaseRow): boolean {
  return caller !== null && (isHeldBy(lease, caller) || caller.isHostManager);
}

export function toLeaseSummary(
  caller: Caller | null,
  name: string,
  leases: readonly LeaseRow[],
): LeaseSummary {
  const visible = leases.filter((lease) => isLeaseVisible(caller, lease));

  return {
    leases: visible.map((lease) => toApiLease(name, lease)),
    otherCount: leases.length - visible.length,
  };
}
