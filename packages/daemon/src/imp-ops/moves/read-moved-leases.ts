import type { ImpRecord } from '../../platform/db/list-imps';
import { listLeases, writeMovedLeases } from '../../platform/db/list-leases';
import type { ImpDatabase } from '../../platform/db/open-database';
import { toLegacyPrincipal } from '../../platform/principal/to-legacy-principal';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { MAX_LEASE_REMAINING_MS, MAX_MOVED_LEASES, MovedLeaseOwnerSchema } from './move-header';
import type { MoveHeader, MovedLease } from './move-header';
import { OfferRefusalError } from './offer-refusal-error';

interface MoveLeasesDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
}

export async function readMovedLeases(
  deps: MoveLeasesDeps,
  imp: ImpRecord,
): Promise<MoveHeader['imp']['leases']> {
  const at = deps.now();

  const leases = await listLeases(deps.db, at, [imp.id]);

  return leases.map((lease) => {
    const remainingMs = lease.until === null ? null : lease.until.getTime() - at;

    if (remainingMs !== null && remainingMs > MAX_LEASE_REMAINING_MS) {
      getImpdLogger('move')
        .with({ imp: imp.name })
        .info('lease {principal} {label} ends past 100 years; it moves with 100 years left', {
          principal: lease.principal,
          label: lease.label,
        });
    }

    return {
      principal: toLegacyPrincipal(lease.principal),
      label: lease.label,
      display: lease.display,
      remainingMs: remainingMs === null ? null : Math.min(remainingMs, MAX_LEASE_REMAINING_MS),
      createdAt: lease.createdAt,
    };
  });
}

export async function requireLeasesKept(
  deps: Pick<MoveLeasesDeps, 'db' | 'now'>,
  imp: ImpRecord,
  keepsLeases: boolean,
): Promise<void> {
  const leases = await listLeases(deps.db, deps.now(), [imp.id]);

  if (leases.length > 0 && !keepsLeases) {
    throw new OfferRefusalError(
      `the target's impd predates moving leases and would drop the imp's ${String(leases.length)} lease(s); upgrade it, or release them first`,
    );
  }

  if (leases.length > MAX_MOVED_LEASES) {
    throw new OfferRefusalError(
      `the imp has ${String(leases.length)} leases, more than a move carries (${String(MAX_MOVED_LEASES)}); release some first`,
    );
  }

  const unfit = leases.find(
    (lease) =>
      !MovedLeaseOwnerSchema.safeParse({ ...lease, principal: toLegacyPrincipal(lease.principal) })
        .success,
  );

  if (unfit !== undefined) {
    throw new OfferRefusalError(
      `the imp's lease ${unfit.label} of ${unfit.principal.slice(0, 64)} has an owner or label a move cannot carry (at most 256 characters); release it first`,
    );
  }
}

export async function writeReceivedLeases(
  deps: MoveLeasesDeps,
  header: MoveHeader,
  headerAt: number,
): Promise<void> {
  if (header.imp.leases === undefined) {
    getImpdLogger('move')
      .with({ imp: header.imp.name })
      .info("the source's impd predates moving leases; it arrives with none");

    return;
  }

  const now = deps.now();

  const live = header.imp.leases.flatMap((lease) => {
    const until = readMovedLeaseEnd(lease, headerAt);

    if (until !== null && until.getTime() <= now) {
      return [];
    }

    return [
      {
        principal: lease.principal,
        label: lease.label,
        display: lease.display,
        until,
        createdAt: lease.createdAt,
      },
    ];
  });

  await writeMovedLeases(deps.db, header.imp.id, live);
}

function readMovedLeaseEnd(lease: Readonly<MovedLease>, headerAt: number): Date | null {
  return lease.remainingMs === null ? null : new Date(headerAt + lease.remainingMs);
}
