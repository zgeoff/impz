import type { Lease, LeaseSummary } from '@impz/api';
import { LEGACY_PRINCIPAL } from '../../platform/db/list-leases';
import type { LeaseRecord } from '../../platform/db/list-leases';
import { buildForbiddenError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { LeasedError } from '../../platform/errors/leased-error';
import { formatCaller } from '../../platform/principal/caller';
import type { Caller } from '../../platform/principal/caller';
import { isHostManager } from '../../platform/principal/is-host-manager';
import { isImpVisible } from '../../platform/principal/is-imp-visible';
import { toPrincipalSub } from '../../platform/principal/to-principal-id';
import type { Principal } from '../../platform/principal/types';
import { RamBudgetError } from '../../vm/imps-contract/ram-budget-error';
import type { ProtectedImp } from '../../vm/imps-contract/ram-budget-error';

// The lease's holder is the principal ID's `sub`; the lease row stores it as the principal string
// from before principal IDs.
export function requireLeaseHolder(
  caller: Readonly<Caller>,
  principal: Readonly<Principal>,
): {
  readonly principal: string;
  readonly display: string;
} {
  if (caller.principal === null) {
    throw buildForbiddenError(
      `${formatCaller(caller)} has no stable identity, so it cannot hold a lease; use a token`,
    );
  }

  return { principal: principal.id.sub, display: caller.display };
}

// Who reads a lease: the caller owns the leases its principal string holds, and the principal says
// what else it may see.
export interface LeaseViewer {
  readonly caller: Readonly<Caller>;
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
function isLeaseHeldBy(
  stored: string,
  viewer: Readonly<Pick<LeaseViewer, 'caller' | 'principal'>>,
): boolean {
  return (
    viewer.caller.principal !== null &&
    stored !== LEGACY_PRINCIPAL &&
    toPrincipalSub(stored) === viewer.principal.id.sub
  );
}

export function toCallerError(error: unknown, viewer: Readonly<LeaseViewer> | null): unknown {
  if (!(error instanceof LeasedError || error instanceof RamBudgetError)) {
    return error;
  }

  const data: unknown = error.data;
  const base = typeof data === 'object' && data !== null ? data : {};

  const shown =
    error instanceof LeasedError
      ? toLeaseSummary(viewer, error.impName, error.leases)
      : buildVisibleProtected(viewer, error.protectedImps);

  return new ImpdError(error.code, {
    status: error.status,
    message: error.message,
    data: { ...base, ...shown },
    cause: error.cause,
  });
}

function buildVisibleProtected(
  viewer: Readonly<LeaseViewer> | null,
  imps: readonly ProtectedImp[],
) {
  const visible =
    viewer === null
      ? []
      : imps.filter((imp) =>
          isImpVisible(viewer.principal, imp.attributes, 'manage', viewer.nowMs),
        );

  return {
    protected: visible.map((imp) => ({
      name: imp.name,
      ramMib: imp.ramMib,
      leased: imp.leased,
      busy: imp.busy,
    })),
    protectedHidden: imps.length - visible.length,
  };
}
