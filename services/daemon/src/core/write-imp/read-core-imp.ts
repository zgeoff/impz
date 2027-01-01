import type { ImpRef } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import { listImps, readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { readImpByRef } from '../../platform/db/read-imp-by-ref';
import { toClaimKey } from '../../platform/db/to-imp-claim';
import { toImpRecord } from '../../platform/db/to-imp-record';
import { toImpDefinition } from '../definition/to-imp-definition';
import type { ImpID } from '../tables/types';
import type { ColdBoot, Imp } from './imp';

export interface Activity {
  readonly isBusy: (id: string) => boolean;
  readonly uses: (id: string) => Readonly<Record<string, number>>;
}

export async function readCoreImp(db: ImpQueries, id: ImpID, activity: Activity) {
  const row = await readImpById(db, id);

  if (row === undefined) {
    return null;
  }

  return { imp: await readImpOfRow(db, row, activity), row };
}

export async function readCoreImpByRef(
  db: ImpQueries,
  ref: Readonly<ImpRef>,
  activity: Activity,
): Promise<Imp | null> {
  const row = await readImpByRef(db, ref);

  return row === undefined ? null : readImpOfRow(db, row, activity);
}

async function readImpOfRow(db: ImpQueries, row: ImpRecord, activity: Activity): Promise<Imp> {
  const coldBoots = await readColdBoots(db, [row.id]);

  return buildCoreImp(row, coldBoots.get(row.id) ?? [], activity);
}

export async function readImpSnapshot(db: ImpQueries, id: string, activity: Activity) {
  const row = await readImpById(db, id);

  if (row === undefined) {
    return null;
  }

  return {
    imp: await readImpOfRow(db, row, activity),
    row,
    hidden: isHidden(row),
    claimKey: toClaimKey(row.claim),
  };
}

export async function listCoreImps(db: ImpQueries, which: 'shown' | 'all', activity: Activity) {
  const all = await listImps(db);

  const rows = which === 'shown' ? all.filter((row) => !isHidden(row)) : all;

  const boots =
    rows.length === 0
      ? new Map<string, ColdBoot[]>()
      : await readColdBoots(
          db,
          rows.map((row) => row.id),
        );

  return rows.map((row) => buildCoreImp(row, boots.get(row.id) ?? [], activity));
}

// The imps of a copy of a database, where nothing runs
export function listCopiedImps(copy: ImpQueries) {
  return listCoreImps(copy, 'all', { isBusy: () => false, uses: () => ({}) });
}

export async function readCoreImps(
  db: ImpQueries,
  ids: readonly string[],
  activity: Activity,
): Promise<Imp[]> {
  if (ids.length === 0) {
    return [];
  }

  const rows = await db.selectFrom('imps').selectAll().where('id', 'in', ids).execute();
  const boots = await readColdBoots(db, ids);

  return rows.map((row) => buildCoreImp(toImpRecord(row), boots.get(row.id) ?? [], activity));
}

export async function readColdBoots(db: ImpQueries, ids: readonly string[]) {
  const rows = await db
    .selectFrom('imp_cold_boots')
    .select(['imp_id', 'boot_id as bootID', 'at as atMs', 'cause'])
    .where('imp_id', 'in', ids)
    .orderBy('seq')
    .execute();

  const boots = new Map<string, ColdBoot[]>();

  for (const row of rows) {
    const { imp_id: impID, ...boot } = row;

    boots.set(impID, [...(boots.get(impID) ?? []), boot]);
  }

  return boots;
}

export function buildCoreImp(row: ImpRecord, boots: readonly ColdBoot[], activity: Activity): Imp {
  return {
    id: toTagged<ImpID>(row.id),
    ...toImpDefinition(row, boots),
    state: row.state,
    error: row.error,
    vmID: row.vmId,
    slot: row.slot,
    claim: row.claim ?? null,
    lastActiveAtMs: row.lastActiveAt.getTime(),
    lastRequestAtMs: row.lastRequestAt?.getTime() ?? null,
    awakeUntilMs: row.holdUntil?.getTime() ?? null,
    createdAtMs: row.createdAt.getTime(),
    madeWith:
      row.firecrackerVersion === null ? null : { firecrackerVersion: row.firecrackerVersion },
    diskChangedAtMs: row.diskChangedAtMs,
    hasHostFaultHold: row.hasOopsHold,
    hostFaultBootID: row.oopsBootId,
    sleptAtMs: row.sleptAt?.getTime() ?? null,
    wakes: row.wakeCount,
    awakeMs: row.awakeMs,
    isBusy: activity.isBusy(row.id),
    uses: activity.uses(row.id),
  };
}

function isHidden(row: ImpRecord) {
  return row.claim?.isHidden === true;
}
