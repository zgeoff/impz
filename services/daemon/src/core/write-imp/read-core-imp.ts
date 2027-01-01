import type { ImpQueries } from '../../platform/db/open-database';
import { toImpDefinition } from '../definition/to-imp-definition';
import { listImps, readImpById } from '../rows/list-imps';
import type { ImpRecord } from '../rows/list-imps';
import { toClaimKey } from '../rows/to-imp-claim';
import { toImpRecord } from '../rows/to-imp-record';
import type { ImpID } from '../tables/types';
import type { ColdBoot, Imp } from './imp';
import { toStoredImp } from './to-stored-imp';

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
  const stored = toStoredImp(row);

  const {
    imageFilesID: _files,
    ip: _ip,
    sleepVMID: _sleepVMID,
    awakeSinceMs: _awakeSinceMs,
    isBuilder: _isBuilder,
    ...imp
  } = stored;

  return {
    ...imp,
    ...toImpDefinition(stored, boots),
    isBusy: activity.isBusy(row.id),
    uses: activity.uses(row.id),
  };
}

function isHidden(row: ImpRecord) {
  return row.claim?.isHidden === true;
}
