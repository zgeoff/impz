import type { Lease, LeaseSummary } from '@impz/api';
import { LEGACY_PRINCIPAL } from '../../platform/db/list-leases';
import type { LeaseRecord } from '../../platform/db/list-leases';
import { buildForbiddenError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { LeasedError } from '../../platform/errors/leased-error';
import { formatPrincipal } from '../../platform/principal/format-principal';
import { isHostManager } from '../../platform/principal/is-host-manager';
import { toPrincipalSub } from '../../platform/principal/to-principal-id';
import type { Principal } from '../../platform/principal/types';

// The lease's holder is the principal ID's `sub`; the lease row stores it as the principal string
// from before principal IDs.
export function requireLeaseHolder(principal: Readonly<Principal>): {
  readonly principal: string;
  readonly display: string;
} {
  if (!principal.canOwn) {
    throw buildForbiddenError(
      `${formatPrincipal(principal)} has no stable identity, so it cannot hold a lease; use a token`,
    );
  }

  return { principal: principal.id.sub, display: principal.leaseDisplay };
}

// Who reads a lease: the principal owns the leases its ID holds, and says what else it may see.
export interface LeaseViewer {
  readonly principal: Readonly<Principal>;
  readonly nowMs: number;
}

export function toApiLease(name: string, lease: Readonly<LeaseRecord>): Lease {
  return {
    name,
    owner: { principal: lease.principal, display: lease.display, label: lease.label },
    until: lease.until,
  };
}

export function toLeaseSummary(
  viewer: Readonly<LeaseViewer> | null,
  name: string,
  leases: readonly LeaseRecord[],
): LeaseSummary {
  const visible = leases.filter((lease) => isLeaseVisible(viewer, lease));

  return {
    leases: visible.map((lease) => toApiLease(name, lease)),
    otherCount: leases.length - visible.length,
  };
}

export function isLeaseVisible(
  viewer: Readonly<LeaseViewer> | null,
  lease: Readonly<LeaseRecord>,
): boolean {
  return (
    viewer !== null &&
    (isLeaseHeldBy(lease.principal, viewer) || isHostManager(viewer.principal, viewer.nowMs))
  );
}

// A lease row names its holder by the principal string from before principal IDs.
function isLeaseHeldBy(stored: string, viewer: Readonly<Pick<LeaseViewer, 'principal'>>): boolean {
  return (
    viewer.principal.canOwn &&
    stored !== LEGACY_PRINCIPAL &&
    toPrincipalSub(stored) === viewer.principal.id.sub
  );
}

export function toLeaseError(error: unknown, viewer: Readonly<LeaseViewer> | null): unknown {
  if (!(error instanceof LeasedError)) {
    return error;
  }

  return new ImpdError(error.code, {
    message: error.message,
    data: toLeaseSummary(viewer, error.impName, error.leases),
    cause: error.cause,
  });
}
