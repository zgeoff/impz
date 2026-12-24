import { buildRefused } from '../../core/build-refused';
import { isRefused } from '../../core/is-refused';
import type {
  Ask,
  Core,
  Feature,
  Held,
  ImpEvent,
  ImpID,
  Imps,
  Refused,
  Trx,
  WritableImp,
} from '../../core/types';
import { calculateAwakeUntil, calculateLeaseEnd } from './calculate-lease-end';
import { HOLD_LABEL, LEGACY_PRINCIPAL } from './constants';
import { isBlockingLease, isHeldBy, isLiveLease } from './is-blocking-lease';
import { LEASE_MIGRATIONS } from './lease-migrations';
import { toLeaseSummary } from './to-lease-summary';
import type { LeaseHolder, LeaseRow, LeaseTables, NamedLease } from './types';

// all that the feature may reach
interface LeaseNeeds extends Pick<
  Core,
  'transact' | 'openTables' | 'appendEvent' | 'writeLog' | 'now'
> {
  readonly imps: Pick<Imps, 'withImp' | 'writeImp' | 'listImps'>;
}

interface LeaseChange {
  readonly put?: Omit<LeaseRow, 'impID'>;
  readonly remove?: (lease: LeaseRow) => boolean;
}

export interface Leases extends Feature {
  // wakes the imp first, so a lease never names an imp that failed to wake
  readonly acquireLease: (
    ask: Ask,
    holder: LeaseHolder,
    label: string,
    ttlSeconds: number,
  ) => Promise<NamedLease | Refused>;

  // neither a renewal nor a release wakes the imp
  readonly renewLease: (
    ask: Ask,
    holder: LeaseHolder,
    label: string,
    ttlSeconds: number,
  ) => Promise<NamedLease | Refused>;

  // false when the holder had no such lease
  readonly releaseLease: (
    ask: Ask,
    holder: LeaseHolder,
    label: string,
  ) => Promise<boolean | Refused>;

  // Holds the imp awake for that long from now, then wakes it. 0 ends the hold and wakes nothing.
  readonly holdImp: (ask: Ask, holder: LeaseHolder, seconds: number) => Promise<Refused | null>;
  readonly listLeases: () => Promise<readonly NamedLease[]>;
}

type LeaseEvent = Omit<ImpEvent, 'impID'>;

const HELD: LeaseEvent = { kind: 'held' };

export function createLeases(needs: LeaseNeeds): Leases {
  const tables = needs.openTables<LeaseTables>({ feature: 'leases', perImp: { imp_leases: true } });

  const listLive = async (id: ImpID | null, trx?: Trx) => {
    const every = tables.select('imp_leases', trx);

    const rows = await (id === null ? every : every.where('impID', '=', id)).list();

    const nowMs = needs.now();

    return rows.filter((lease) => isLiveLease(lease, nowMs)).toSorted(compareLeases);
  };

  const listBlocking = async (id: ImpID) => {
    const live = await listLive(id);

    return live.filter((lease) => isBlockingLease(lease));
  };

  // the one write of the table: it drops the ended leases, and moves the time that the imp stays
  // awake until
  const updateLeases = async (
    trx: Trx,
    imp: WritableImp,
    change: LeaseChange,
  ): Promise<{ readonly removed: number } | Refused> => {
    const rows = await tables.select('imp_leases', trx).where('impID', '=', imp.id).list();

    const nowMs = needs.now();

    const removed = rows.filter(
      (lease) => isLiveLease(lease, nowMs) && change.remove?.(lease) === true,
    );

    const ended = rows.filter((lease) => !isLiveLease(lease, nowMs));

    for (const lease of [...ended, ...removed]) {
      await tables.removeFor(trx, imp, 'imp_leases', {
        principal: lease.principal,
        label: lease.label,
      });
    }

    if (change.put !== undefined) {
      await tables.putFor(trx, imp, 'imp_leases', change.put);
    }

    const left = await tables.select('imp_leases', trx).where('impID', '=', imp.id).list();

    const updated = await needs.imps.writeImp(
      trx,
      { id: imp.id, by: 'impd' },
      { awakeUntilMs: calculateAwakeUntil(left) },
    );

    return isRefused(updated) ? updated : { removed: removed.length };
  };

  const writeHeld = (
    held: Held,
    change: LeaseChange,
    pickEvent: (removed: number) => LeaseEvent | null,
  ): Promise<{ readonly removed: number } | Refused> =>
    needs.transact(async (trx) => {
      const imp = await needs.imps.writeImp(trx, { id: held.imp.id, by: 'impd' }, {});

      if (isRefused(imp)) {
        return imp;
      }

      const written = await updateLeases(trx, imp, change);

      if (isRefused(written)) {
        return written;
      }

      const event = pickEvent(written.removed);

      if (event !== null) {
        await needs.appendEvent(trx, { impID: imp.id, ...event });
      }

      return written;
    });

  const startHeld = async (held: Held): Promise<Refused | null> => {
    const active = await needs.transact((trx) =>
      needs.imps.writeImp(trx, { id: held.imp.id, by: 'impd' }, { lastActiveAtMs: needs.now() }),
    );

    return isRefused(active) ? active : held.start();
  };

  const readOwn = async (id: ImpID, holder: LeaseHolder, label: string) => {
    const live = await listLive(id);

    return live.find((lease) => isHeldBy(lease, holder) && lease.label === label);
  };

  return {
    name: 'leases',
    migrations: LEASE_MIGRATIONS,

    acquireLease: (ask, holder, label, ttlSeconds) =>
      needs.imps.withImp(ask, async (held) => {
        const refused = await startHeld(held);

        if (refused !== null) {
          return refused;
        }

        const nowMs = needs.now();

        const live = await readOwn(held.imp.id, holder, label);

        const lease = {
          principal: live?.principal ?? holder.storedID,
          label,
          display: holder.display,
          until: calculateLeaseEnd(live, nowMs, ttlSeconds),
          createdAt: live?.createdAt ?? nowMs,
        };

        const written = await writeHeld(held, { put: lease }, () => HELD);

        return isRefused(written)
          ? written
          : { imp: held.imp, lease: { ...lease, impID: held.imp.id } };
      }),

    renewLease: (ask, holder, label, ttlSeconds) =>
      needs.imps.withImp(ask, async (held) => {
        const live = await readOwn(held.imp.id, holder, label);

        if (live === undefined) {
          return buildRefused(
            'LEASE_NOT_HELD',
            `the caller holds no live lease ${label} on imp ${held.imp.name}`,
          );
        }

        const lease = {
          ...live,
          display: holder.display,
          until: calculateLeaseEnd(live, needs.now(), ttlSeconds),
        };

        const written = await writeHeld(held, { put: lease }, () => null);

        return isRefused(written) ? written : { imp: held.imp, lease };
      }),

    releaseLease: (ask, holder, label) =>
      needs.imps.withImp(ask, async (held) => {
        const written = await writeHeld(
          held,
          { remove: (lease) => isHeldBy(lease, holder) && lease.label === label },
          (removed) => (removed === 0 ? null : HELD),
        );

        return isRefused(written) ? written : written.removed > 0;
      }),

    holdImp: (ask, holder, seconds) =>
      needs.imps.withImp(ask, async (held) => {
        if (seconds === 0) {
          const released = await writeHeld(
            held,
            {
              remove: (lease) =>
                lease.label === HOLD_LABEL &&
                (lease.principal === LEGACY_PRINCIPAL || isHeldBy(lease, holder)),
            },
            () => HELD,
          );

          return isRefused(released) ? released : null;
        }

        const nowMs = needs.now();

        const live = await readOwn(held.imp.id, holder, HOLD_LABEL);

        const hold = {
          principal: live?.principal ?? holder.storedID,
          label: HOLD_LABEL,
          display: holder.display,
          until: nowMs + seconds * 1000,
          createdAt: live?.createdAt ?? nowMs,
        };

        const written = await writeHeld(held, { put: hold }, () => HELD);

        return isRefused(written) ? written : startHeld(held);
      }),

    listLeases: async () => {
      const [imps, leases] = await Promise.all([needs.imps.listImps(), listLive(null)]);

      const byID = new Map(imps.map((imp) => [imp.id, imp]));

      return leases.flatMap((lease) => {
        const imp = byID.get(lease.impID);

        return imp === undefined ? [] : [{ imp, lease }];
      });
    },

    readView: async (ids) => {
      const [only] = ids;
      const one = ids.length === 1 && only !== undefined ? only : null;

      const leases = await listLive(one);

      const byImp = Map.groupBy(leases, (lease) => lease.impID);

      return (imp, caller) => ({
        leases: toLeaseSummary(caller, imp.name, byImp.get(imp.id) ?? []),
      });
    },

    readLeftBehind: async (id) => {
      const live = await listLive(id);

      return live.length === 0 ? null : `${String(live.length)} lease(s)`;
    },

    hooks: {
      beforeStop: async (imp, stop) => {
        if (stop.how === 'forced') {
          return async (trx, stopped) => {
            const written = await updateLeases(trx, stopped, { remove: isBlockingLease });

            if (isRefused(written) || written.removed === 0) {
              return;
            }

            await needs.appendEvent(trx, {
              impID: stopped.id,
              kind: 'released',
              body: { released: written.removed },
            });

            needs.writeLog(stopped, 'a forced sleep or stop ended {removed} lease(s)', {
              removed: String(written.removed),
            });
          };
        }

        const blocking = await listBlocking(imp.id);

        return blocking.length === 0
          ? null
          : buildRefused(
              'LEASED',
              `imp ${imp.name} has ${String(blocking.length)} lease(s); force ends them`,
              {
                data: toLeaseSummary(null, imp.name, blocking),
                showTo: (caller) => toLeaseSummary(caller, imp.name, blocking),
              },
            );
      },
    },
  };
}

function compareLeases(left: LeaseRow, right: LeaseRow): number {
  return (
    left.createdAt - right.createdAt ||
    compareText(left.principal, right.principal) ||
    compareText(left.label, right.label)
  );
}

// in the order of the characters' codes, as SQLite sorts text
function compareText(left: string, right: string): number {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}
