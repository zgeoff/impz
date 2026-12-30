import { toTagged } from '@zgeoff/std';
import { listImps, readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { readStoredClaimKey } from '../../platform/db/to-imp-claim';
import { toImpRecord } from '../../platform/db/to-imp-record';
import { toImpDefinition } from '../definition/to-imp-definition';
import type { ImpID } from '../tables/types';
import { buildMoveClaim } from './build-move-claim';
import type { ClaimToken } from './claim';
import type { ColdBoot, Imp } from './imp';
import { readSendingTicket } from './read-sending-ticket';

export interface Activity {
  readonly isBusy: (id: string) => boolean;
  readonly uses: (id: string) => Readonly<Record<string, number>>;
}

export async function readCoreImp(
  db: ImpQueries,
  id: ImpID,
  activity: Activity,
  proofToken?: ClaimToken,
) {
  const row = await readImpById(db, id);

  if (row === undefined) {
    return null;
  }

  const ticket = await readMoveTicket(db, row, proofToken);

  const move = row.moveState === null ? null : buildMoveClaim(row.moveState, ticket ?? '');

  const coldBoots = await readColdBoots(db, [id]);

  return {
    imp: buildCoreImp(row, coldBoots.get(id) ?? [], activity, move),
    row,
    ticket,
    token: ticket === null ? null : (move?.token ?? null),
  };
}

async function readMoveTicket(db: ImpQueries, row: ImpRecord, proofToken: ClaimToken | undefined) {
  if (row.moveState === 'receiving') {
    if (row.moveTicketId !== null || proofToken === undefined) {
      return row.moveTicketId;
    }

    // An older receiving imp is linked from its ticket instead of recording the ticket itself.
    const tickets = await db
      .selectFrom('move_tickets')
      .select('id')
      .where('kind', '=', 'set')
      .where('imp_id', '=', row.id)
      .where('committed_at', 'is', null)
      .execute();

    const matching = tickets.find(
      (ticket) => buildMoveClaim('receiving', ticket.id).token === proofToken,
    );

    return matching?.id ?? null;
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
    imp,
    row,
    hidden: isHidden(row),
    claimKey: readStoredClaimKey(row.claim),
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
    row.claim ??
    (move === null
      ? null
      : { ownerMay: move.ownerMay, isHidden: move.isHidden, refusal: move.refusal });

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

function isHidden(row: ImpRecord) {
  return (
    row.kind === 'builder' ||
    row.moveState === 'receiving' ||
    row.moveState === 'moved' ||
    row.claim?.isHidden === true
  );
}
