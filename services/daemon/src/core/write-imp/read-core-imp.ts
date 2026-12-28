import { toTagged } from '@zgeoff/std';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { toImpRecord } from '../../platform/db/to-imp-record';
import { toImpDefinition } from '../definition/to-imp-definition';
import type { ImpID } from '../tables/types';
import { buildMoveClaim } from './build-move-claim';
import type { ColdBoot, Imp } from './imp';
import { readSendingTicket } from './read-sending-ticket';

export interface Activity {
  readonly isBusy: (id: string) => boolean;
  readonly uses: (id: string) => Readonly<Record<string, number>>;
}

export async function readCoreImp(db: ImpQueries, id: ImpID, activity: Activity) {
  const row = await readImpById(db, id);

  if (row === undefined) {
    return null;
  }

  const ticket = await readMoveTicket(db, row);

  const move = row.moveState === null ? null : buildMoveClaim(row.moveState, ticket ?? '');

  const coldBoots = await readColdBoots(db, [id]);

  return {
    imp: buildCoreImp(row, coldBoots.get(id) ?? [], activity, move),
    row,
    ticket,
    token: ticket === null ? null : (move?.token ?? null),
  };
}

function readMoveTicket(db: ImpQueries, row: ImpRecord) {
  if (row.moveState === 'receiving') {
    return row.moveTicketId;
  }

  if (row.moveState === null) {
    return null;
  }

  const moved = row.moveState === 'moved';

  return readSendingTicket(db, row.id, moved);
}

export async function readImpSnapshot(db: ImpQueries, id: string, activity: Activity) {
  const row = await readImpById(db, id);

  if (row === undefined) {
    return null;
  }

  const boots = await readColdBoots(db, [id]);

  const imp = buildCoreImp(row, boots.get(id) ?? [], activity);

  return {
    imp: structuredClone(imp),
    hidden: row.kind === 'builder' || imp.claim?.isHidden === true,
  };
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

async function readColdBoots(db: ImpQueries, ids: readonly string[]) {
  const rows = await db
    .selectFrom('imp_cold_boots')
    .select(['imp_id', 'boot_id as bootID', 'at as atMs', 'cause'])
    .where('imp_id', 'in', ids)
    .orderBy('seq')
    .execute();

  return Map.groupBy(rows, (row) => row.imp_id);
}

function buildCoreImp(
  row: ImpRecord,
  boots: readonly ColdBoot[],
  activity: Activity,
  move = row.moveState === null ? null : buildMoveClaim(row.moveState, ''),
): Imp {
  const claim =
    move === null
      ? null
      : { ownerMay: move.ownerMay, isHidden: move.isHidden, refusal: move.refusal };

  const coldBoots = boots.map((boot) => ({
    bootID: boot.bootID,
    atMs: boot.atMs,
    cause: boot.cause,
  }));

  return {
    id: toTagged<ImpID>(row.id),
    ...toImpDefinition(row, coldBoots),
    state: row.state,
    error: row.error,
    vmID: row.vmId,
    slot: row.slot,
    claim,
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
