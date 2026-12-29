import { parseImpRef } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type * as z from 'zod';
import type { ApiPart, Call, Handlers, PartCaller } from '../../api/types';
import { defineCopyPart } from '../../core/definition/define-copy-part';
import type { StopPart } from '../../core/life/stop/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import { createLeaseStore, isBlockingLease } from './create-lease-store';
import type { LeaseSchema, LeaseSummarySchema } from './lease-schema';
import type { LeaseDeps, LeaseRow } from './types';

type LeaseSummary = z.infer<typeof LeaseSummarySchema>;

export const leasesCopyPart = defineCopyPart('leases', {
  twin: 'silent',
  same: 'drop',
  kept: 'silent',
});

interface Snapshot {
  readonly name: string;
  readonly rows: readonly LeaseRow[];
}

export function createLeases(deps: LeaseDeps) {
  const store = createLeaseStore(deps);

  const snapshots = new WeakMap<Refused, Snapshot>();

  const splitLeases = (
    name: string,
    rows: readonly LeaseRow[],
    caller: PartCaller,
  ): LeaseSummary => {
    const visible = caller.access.isHostManager(deps.nowMs())
      ? rows
      : rows.filter((row) => store.isHeldBy(row, caller.principal));

    return {
      leases: visible.map((row) => toApiLease(name, row)),
      otherCount: rows.length - visible.length,
    };
  };

  const withHolder = <T>(call: Call, work: (start: () => Promise<void>) => Promise<T>) => {
    const principal = call.caller.principal;

    if (!principal.canOwn) {
      return Promise.resolve(
        buildRefused(
          'FORBIDDEN',
          `${principal.kind} ${principal.display} has no stable identity, so it cannot hold a lease; use a token`,
        ),
      );
    }

    return deps.withImp(call.impID, work);
  };

  const startHeld = async (call: Call, start: () => Promise<void>) => {
    const active = await deps.transact((trx, atMs) =>
      deps.writeImp(trx, { id: call.impID, by: call.by }, { lastActiveAtMs: atMs }),
    );

    if (isRefused(active)) {
      return active;
    }

    await start();

    return null;
  };

  const procedures: Handlers<'leases'> = {
    leases: {
      acquire: (input, call) =>
        withHolder(call, async (start) => {
          const refused = await startHeld(call, start);

          if (refused) {
            return refused;
          }

          const written = await store.writeLease(call, input, 'acquire');

          return isRefused(written) ? written : toApiLease(written.name, written.row);
        }),
      renew: (input, call) =>
        withHolder(call, async () => {
          const written = await store.writeLease(call, input, 'renew');

          return isRefused(written) ? written : toApiLease(written.name, written.row);
        }),
      release: (input, call) =>
        withHolder(call, async () => {
          const count = await store.removeLeases(call.impID, call.by, {
            kind: 'release',
            principal: call.caller.principal,
            label: input.label,
          });

          return isRefused(count) ? count : { released: count > 0 };
        }),
      list: async (input, call) => {
        const imps = await deps.listImps();

        const name = input.name;
        const ref = name === undefined ? undefined : parseImpRef(name);

        const named = ref
          ? imps.find((imp) =>
              ref.kind === 'id'
                ? imp.id === ref.id
                : imp.name === ref.name && imp.project === ref.project,
            )
          : undefined;

        const matches = named === undefined ? [] : [named];
        const candidates = name === undefined ? imps : matches;

        const listVisible = (caller: PartCaller, nowMs: number) =>
          candidates.filter(
            (imp) =>
              caller.access.canSee(imp, nowMs) && !caller.access.decideImp(imp, 'exec', nowMs),
          );

        const initialNowMs = deps.nowMs();
        const initiallyVisible = listVisible(call.caller, initialNowMs);

        const live = await store.listLive(initiallyVisible.map((imp) => toTagged<ImpID>(imp.id)));
        const refreshed = await call.readCaller();

        const caller = refreshed.caller;
        const nowMs = refreshed.nowMs;

        if (ref && name !== undefined) {
          const absent = buildRefused('NOT_FOUND', `imp ${name} not found`, { kind: 'imp', name });

          const target = named ?? {
            id: '',
            labels: {},
            owner: null,
            name: ref.kind === 'id' ? '' : ref.name,
            project: ref.kind === 'id' ? null : ref.project,
          };

          if (named?.isHidden === true || caller.access.decideImp(target, 'read', nowMs)) {
            return absent;
          }

          const refusal = caller.access.decideImp(target, 'exec', nowMs);

          if (refusal || !named) {
            return refusal ?? absent;
          }
        }

        const allowed = named ? [named] : listVisible(caller, nowMs);

        const names = new Map(allowed.map((imp) => [toTagged<ImpID>(imp.id), imp.name]));

        const all =
          call.caller.access.isHostManager(initialNowMs) && caller.access.isHostManager(nowMs);

        return live.flatMap((row) => {
          const impName = names.get(row.impID);

          return impName !== undefined &&
            (input.label === undefined || input.label === row.label) &&
            (all || store.isHeldBy(row, caller.principal))
            ? [toApiLease(impName, row)]
            : [];
        });
      },
    },
    imps: {
      hold: async (input, call) => {
        const seconds = input.seconds;

        const result = await withHolder(call, async (start) => {
          if (seconds === 0) {
            return store.removeLeases(call.impID, call.by, {
              kind: 'hold',
              principal: call.caller.principal,
              label: 'hold',
            });
          }

          const written = await store.writeLease(
            call,
            { label: 'hold', ttlSeconds: seconds },
            'hold',
          );

          return isRefused(written) ? written : startHeld(call, start);
        });

        return isRefused(result) ? result : call.showImp(call.impID);
      },
    },
  };

  return {
    name: 'leases',
    procedures,
    flags: { leases: true },
    impFields: {
      names: ['leases'],
      readEvent: async (ids) => {
        const rows = await store.listLive(ids);

        const groups = Map.groupBy(rows, (row) => row.impID);

        return new Map(
          ids.map((id) => [
            id,
            { leases: { leases: [], otherCount: groups.get(id)?.length ?? 0 } },
          ]),
        );
      },
      read: async (imps, caller) => {
        const rows = await store.listLive(imps.map((imp) => imp.id));

        const groups = Map.groupBy(rows, (row) => row.impID);

        return new Map(
          imps.map((imp) => [
            imp.id,
            { leases: splitLeases(imp.name, groups.get(imp.id) ?? [], caller) },
          ]),
        );
      },
    },
    hookCodes: { stop: ['LEASED'] },
    hooks: {
      requiredStopRows: 'forced',
      beforeStop: async (imp, stop) => {
        if (stop.to === 'gone' || stop.how === 'shutdown' || stop.how === 'restart') {
          return null;
        }

        const id = toTagged<ImpID>(imp.id);

        if (stop.how === 'forced') {
          return async (trx) => {
            const count = await store.removeLeases(id, 'impd', { kind: 'forced' }, trx);

            invariant(!isRefused(count), 'The stopped imp must still be writable.');

            if (count > 0) {
              deps.logInfo(
                imp.name,
                'a forced sleep or stop ended {removed} lease(s)',
                {
                  removed: String(count),
                },
                trx,
              );
            }
          };
        }

        const live = await store.listLive([id]);

        const rows = live.filter((row) => isBlockingLease(row));

        if (rows.length === 0) {
          return null;
        }

        const refused = buildRefused(
          'LEASED',
          `imp ${imp.name} has ${String(rows.length)} lease(s); force ends them`,
          { leases: [], otherCount: rows.length },
        );

        snapshots.set(refused, { name: imp.name, rows });

        return refused;
      },
    },
    refusals: {
      LEASED: (refused, caller) => {
        const snapshot = snapshots.get(refused);

        invariant(snapshot, 'Expected the leases that blocked the stop.');

        return Promise.resolve({
          ...refused,
          data: splitLeases(snapshot.name, snapshot.rows, caller),
        });
      },
    },
    readMoveOmission: async (id) => {
      const live = await store.listLive([toTagged<ImpID>(id)]);

      const count = live.length > 0 ? live.length : null;

      return leasesCopyPart.pick('same', count).kind === 'drop'
        ? { count: live.length, what: 'lease(s)' }
        : null;
    },
  } as const satisfies ApiPart & StopPart;
}

type Lease = z.infer<typeof LeaseSchema>;

function toApiLease(name: string, row: LeaseRow): Lease {
  return {
    name,
    owner: { principal: row.holder, display: row.display, label: row.label },
    until: row.untilMs === null ? null : new Date(row.untilMs),
  };
}
