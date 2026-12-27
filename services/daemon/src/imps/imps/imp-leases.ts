import type { Imp } from '@impz/api';
import type { StopPart } from '../../core/life/stop/types';
import type { ImpTurns } from '../../core/turns/create-imp-turns';
import { toHeldRecord } from '../../core/turns/to-held-record';
import { listImps, updateImpActivity } from '../../platform/db/list-imps';
import {
  HOLD_LABEL,
  LEGACY_PRINCIPAL,
  isBlockingLease,
  listLeases,
  removeLeases,
  writeLease,
} from '../../platform/db/list-leases';
import type { LeaseRecord } from '../../platform/db/list-leases';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { buildLeaseNotHeldError } from '../../platform/errors/build-not-found-error';
import { LeasedError } from '../../platform/errors/leased-error';
import { toLegacyPrincipal } from '../../platform/principal/to-legacy-principal';
import { toPrincipalSub } from '../../platform/principal/to-principal-id';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ImpClock, ImpHost } from './imp-context';
import type { ImpPresenter } from './imp-presenter';
import type { ImpVmOps } from './imp-vm-ops';

// A lease row names its holder by the principal string from before principal IDs, so an older impd
// that a move lands it on still matches it; `principal` here is the holder's ID `sub`.
interface LeaseHolder {
  readonly principal: string;
  readonly display: string;
}

interface NamedLease {
  readonly name: string;
  readonly lease: LeaseRecord;
}

export interface ImpLeases {
  readonly acquireLease: (
    target: ImpTarget,
    holder: LeaseHolder,
    label: string,
    ttlSeconds: number,
  ) => Promise<NamedLease>;

  readonly renewLease: (
    target: ImpTarget,
    holder: LeaseHolder,
    label: string,
    ttlSeconds: number,
  ) => Promise<NamedLease>;

  readonly releaseLease: (
    target: ImpTarget,
    holder: LeaseHolder,
    label: string,
  ) => Promise<boolean>;

  readonly listLeases: () => Promise<NamedLease[]>;

  readonly readEventViews: (views: readonly Imp[]) => Promise<Imp[]>;

  readonly readLeases: (impIds: readonly string[]) => Promise<Map<string, LeaseRecord[]>>;

  readonly holdImp: (name: ImpTarget, seconds: number, holder: LeaseHolder) => Promise<Imp>;
}

interface ImpLeaseParts {
  readonly context: ImpHost & ImpClock;
  readonly turns: ImpTurns;
  readonly ops: ImpVmOps;
  readonly presenter: ImpPresenter;
}

export function createImpLeases(parts: ImpLeaseParts): ImpLeases {
  const context = parts.context;
  const turns = parts.turns;
  const ops = parts.ops;
  const presenter = parts.presenter;

  const readLease = async (impId: string, principal: string, label: string, at: number) => {
    const leases = await listLeases(context.db, at, [impId]);

    return leases.find((lease) => isHeldBy(lease, principal) && lease.label === label);
  };

  // the stored keys of a holder's leases
  const readHeldKeys = async (impId: string, principal: string, label: string, at: number) => {
    const leases = await listLeases(context.db, at, [impId]);

    return leases
      .filter((lease) => isHeldBy(lease, principal) && lease.label === label)
      .map((lease) => ({ principal: lease.principal, label }));
  };

  return {
    acquireLease: (target, holder, label, ttlSeconds) =>
      turns.withImp(target, async (imp) => {
        await updateImpActivity(context.db, imp.id, new Date(context.now()));

        await ops.requireRunningImp(imp);

        const at = context.now();

        const live = await readLease(imp.id, holder.principal, label, at);

        const lease: LeaseRecord = {
          impId: imp.id,
          principal: live?.principal ?? toLegacyPrincipal(holder.principal),
          label,
          display: holder.display,
          until: buildLeaseEnd(live, at, ttlSeconds),
          createdAt: live?.createdAt ?? new Date(at),
        };

        await writeLease(context.db, lease, { at, reason: 'held' });

        return { name: imp.name, lease };
      }),

    renewLease: (target, holder, label, ttlSeconds) =>
      turns.withImp(target, async (imp) => {
        const at = context.now();

        const live = await readLease(imp.id, holder.principal, label, at);

        if (live === undefined) {
          throw buildLeaseNotHeldError(imp.name, label);
        }

        const lease: LeaseRecord = {
          ...live,
          display: holder.display,
          until: buildLeaseEnd(live, at, ttlSeconds),
        };

        await writeLease(context.db, lease, { at, reason: null });

        return { name: imp.name, lease };
      }),

    releaseLease: (target, holder, label) =>
      turns.withImp(target, async (imp) => {
        const at = context.now();

        const held = await readHeldKeys(imp.id, holder.principal, label, at);
        const released = await removeLeases(context.db, imp.id, held, { at, reason: 'held' });

        return released.removed > 0;
      }),

    listLeases: async () => {
      const at = context.now();

      const [imps, leases] = await Promise.all([listImps(context.db), listLeases(context.db, at)]);

      const names = new Map(imps.map((imp) => [imp.id, imp.name]));

      return leases.flatMap((lease) => {
        const name = names.get(lease.impId);

        return name === undefined ? [] : [{ name, lease }];
      });
    },

    readEventViews: async (views) => {
      const rows = await listLeases(
        context.db,
        context.now(),
        views.map((view) => view.id),
      );

      const byImp = Map.groupBy(rows, (row) => row.impId);

      return views.map((view) => ({
        ...view,
        leases: { leases: [], otherCount: byImp.get(view.id)?.length ?? 0 },
      }));
    },

    readLeases: async (impIds) => {
      const leases = await listLeases(context.db, context.now(), impIds);

      return Map.groupBy(leases, (lease) => lease.impId);
    },

    holdImp: (name, seconds, holder) =>
      turns.withImp(name, async (imp) => {
        const at = context.now();

        if (seconds === 0) {
          const held = await readHeldKeys(imp.id, holder.principal, HOLD_LABEL, at);

          const released = await removeLeases(
            context.db,
            imp.id,
            [...held, { principal: LEGACY_PRINCIPAL, label: HOLD_LABEL }],
            { at, reason: 'held', isEmittedWhenNone: true },
          );

          return presenter.readApi(toHeldRecord(imp, released.imp));
        }

        const live = await readLease(imp.id, holder.principal, HOLD_LABEL, at);

        const updated = await writeLease(
          context.db,
          {
            impId: imp.id,
            principal: live?.principal ?? toLegacyPrincipal(holder.principal),
            label: HOLD_LABEL,
            display: holder.display,
            until: new Date(at + seconds * 1000),
            createdAt: live?.createdAt ?? new Date(at),
          },
          { at, reason: 'held' },
        );

        await updateImpActivity(context.db, imp.id, new Date(context.now()));

        const running = await ops.requireRunningImp(toHeldRecord(imp, updated));

        return presenter.readApi(running);
      }),
  };
}

export function buildLeaseStopPart(context: ImpHost & ImpClock): StopPart {
  return {
    name: 'leases',
    hooks: {
      requiredStopRows: 'forced',
      beforeStop: async (imp, notice) => {
        if (notice.how === 'shutdown' || notice.how === 'restart') {
          return null;
        }

        if (notice.how === 'forced') {
          return async () => {
            const released = await removeLeases(context.db, imp.id, 'blocking', {
              at: context.now(),
              reason: 'released',
            });

            if (released.removed > 0) {
              getImpdLogger('imps')
                .with({ imp: imp.name })
                .info('a forced sleep or stop ended {removed} lease(s)', {
                  removed: String(released.removed),
                });
            }
          };
        }

        const leases = await listLeases(context.db, context.now(), [imp.id]);

        const blocking = leases.filter((lease) => isBlockingLease(lease));

        return blocking.length === 0 ? null : new LeasedError(imp.name, blocking);
      },
    },
    readMoveOmission: async (id) => {
      const leases = await listLeases(context.db, context.now(), [id]);

      return leases.length === 0 ? null : { count: leases.length, what: 'lease(s)' };
    },
  };
}

function isHeldBy(lease: Readonly<LeaseRecord>, principal: string): boolean {
  return lease.principal !== LEGACY_PRINCIPAL && toPrincipalSub(lease.principal) === principal;
}

function buildLeaseEnd(
  lease: LeaseRecord | undefined,
  at: number,
  ttlSeconds: number,
): Date | null {
  const until = at + ttlSeconds * 1000;

  if (lease === undefined) {
    return new Date(until);
  }

  return lease.until === null ? null : new Date(Math.max(lease.until.getTime(), until));
}
