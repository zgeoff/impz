import type { Call } from '../../api/types';
import type { StopWrite } from '../../core/life/stop/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { ImpID, Trx } from '../../core/tables/types';
import type { WritableImp } from '../../core/write-imp/imp';
import { GENERATED_TABLES } from './generated-tables';
import type { Rows } from './generated-tables';
import type { LeaseDeps, LeaseRow, Principal } from './types';

type Key = Pick<LeaseRow, 'holder' | 'label'>;

interface Write {
  readonly label: string;
  readonly ttlSeconds: number;
}

type Removal =
  | { readonly kind: 'forced' }
  | { readonly kind: 'release' | 'hold'; readonly principal: Principal; readonly label: string };

export function createLeaseStore(deps: LeaseDeps) {
  const tables = deps.openTables<Rows>(GENERATED_TABLES);

  const isHeldBy = (row: Key, principal: Principal) =>
    principal.canOwn &&
    row.holder !== 'legacy' &&
    deps.toPrincipalSub(row.holder) === principal.id.sub;

  const readRows = (ids: readonly ImpID[], trx?: Trx) =>
    tables
      .select(trx)
      .from('imp_leases')
      .whereIn('impID', ids)
      .orderBy('createdAtMs', 'asc')
      .orderBy('holder', 'asc')
      .orderBy('label', 'asc')
      .list();

  const listLive = async (ids: readonly ImpID[]) => {
    if (ids.length === 0) {
      return [];
    }

    const rows = await readRows(ids);

    const nowMs = deps.nowMs();

    return rows.filter((row) => isLive(row, nowMs));
  };

  const removeRow = (trx: Trx, imp: WritableImp, row: Key) =>
    tables.removeFor(trx, imp, 'imp_leases', { holder: row.holder, label: row.label });

  const removeEnded = async (trx: Trx, imp: WritableImp, nowMs: number) => {
    const rows = await readRows([imp.id], trx);

    for (const row of rows) {
      if (!isLive(row, nowMs)) {
        await removeRow(trx, imp, row);
      }
    }

    return rows.filter((row) => isLive(row, nowMs));
  };

  const writeAwakeUntil = async (trx: Trx, imp: WritableImp) => {
    const rows = await readRows([imp.id], trx);

    const awakeUntilMs = rows.reduce<number | null>((latest, row) => {
      const end = row.untilMs ?? Number.MAX_SAFE_INTEGER;

      return latest === null ? end : Math.max(latest, end);
    }, null);

    return deps.writeImp(trx, imp, { awakeUntilMs });
  };

  const writeLease = (call: Call, input: Write, kind: 'acquire' | 'renew' | 'hold') =>
    deps.transact(async (trx, atMs) => {
      const imp = await deps.writeImp(trx, { id: call.impID, by: call.by }, {});

      if (isRefused(imp)) {
        return imp;
      }

      const principal = call.caller.principal;

      const rows = await removeEnded(trx, imp, atMs);

      const live = rows.find((row) => row.label === input.label && isHeldBy(row, principal));

      if (kind === 'renew' && !live) {
        return buildRefused(
          'LEASE_NOT_HELD',
          `the caller holds no live lease ${input.label} on imp ${imp.name}`,
        );
      }

      const previous = kind === 'hold' ? undefined : live;

      const lease = {
        holder: live?.holder ?? deps.toLegacyPrincipal(principal.id.sub),
        label: input.label,
        display: principal.leaseDisplay,
        untilMs: calculateEnd(atMs + input.ttlSeconds * 1000, previous),
        createdAtMs: live?.createdAtMs ?? atMs,
      };

      await tables.putFor(trx, imp, 'imp_leases', lease);

      const updated = await writeAwakeUntil(trx, imp);

      if (isRefused(updated)) {
        return updated;
      }

      if (kind !== 'renew') {
        await deps.appendChange(trx, imp.id, 'held');
      }

      return { name: imp.name, row: { ...lease, impID: imp.id } };
    });

  const removeLeases = (
    id: ImpID,
    by: Call['by'] | 'impd',
    which: Removal,
    joined?: Parameters<StopWrite>[0],
  ) => {
    const remove = async (trx: Trx, atMs: number, imp: WritableImp) => {
      const live = await removeEnded(trx, imp, atMs);

      const removed = live.filter((row) =>
        which.kind === 'forced'
          ? isBlockingLease(row)
          : row.label === which.label &&
            (isHeldBy(row, which.principal) || (which.kind === 'hold' && row.holder === 'legacy')),
      );

      for (const row of removed) {
        await removeRow(trx, imp, row);
      }

      const updated = await writeAwakeUntil(trx, imp);

      if (isRefused(updated)) {
        return updated;
      }

      if (which.kind === 'forced' && removed.length > 0) {
        await deps.appendChange(trx, id, 'released', { released: removed.length });
      } else if (removed.length > 0 || which.kind === 'hold') {
        await deps.appendChange(trx, id, 'held');
      }

      return removed.length;
    };

    if (which.kind === 'forced') {
      return deps.transactForcedStop(id, joined, remove);
    }

    return deps.transact(async (trx, atMs) => {
      const imp = await deps.writeImp(trx, { id, by }, {});

      return isRefused(imp) ? imp : remove(trx, atMs, imp);
    });
  };

  return { listLive, writeLease, removeLeases, isHeldBy };
}

export function isBlockingLease(row: Key) {
  return row.holder !== 'legacy' && row.label !== 'hold';
}

function isLive(row: LeaseRow, nowMs: number) {
  return row.untilMs === null || row.untilMs > nowMs;
}

function calculateEnd(endMs: number, live: LeaseRow | undefined) {
  if (endMs > 8_640_000_000_000_000 || live?.untilMs === null) {
    return null;
  }

  return live === undefined ? endMs : Math.max(live.untilMs, endMs);
}
