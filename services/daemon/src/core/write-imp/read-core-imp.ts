import { toTagged } from '@zgeoff/std';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import type { ImpID } from '../tables/types';
import { buildMoveClaim } from './build-move-claim';
import type { Imp } from './imp';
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

  const claim =
    move === null
      ? null
      : { ownerMay: move.ownerMay, isHidden: move.isHidden, refusal: move.refusal };

  const coldBoots = await db
    .selectFrom('imp_cold_boots')
    .select(['boot_id as bootID', 'at as atMs', 'cause'])
    .where('imp_id', '=', id)
    .orderBy('seq')
    .execute();

  const imp: Imp = {
    id: toTagged<ImpID>(row.id),
    name: row.name,
    project: row.project,
    owner: row.owner,
    labels: row.labels,
    imageName: row.imageName ?? '',
    imageDigest: row.imageDigest,
    vcpus: row.vcpus,
    memoryMib: row.memoryMib,
    maxMemoryMib: row.maxMemoryMib,
    cpuLimit: row.cpu.limit,
    cpuWeight: row.cpu.weight,
    diskBytes: row.diskBytes,
    httpPort: row.httpPort,
    servicePorts: row.servicePorts,
    isBackedUp: row.isBackedUp,
    needsNewIdentity: row.isIdentityResetPending,
    needsDiskGrow: row.isDiskGrowPending,
    coldBoots,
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
    diskChangedAtMs: null,
    hostFaultBootID: row.oopsBootId,
    sleptAtMs: row.sleptAt?.getTime() ?? null,
    wakes: row.wakeCount,
    awakeMs: row.awakeMs,
    isBusy: activity.isBusy(id),
    uses: activity.uses(id),
  };

  return { imp, row, ticket, token: ticket === null ? null : (move?.token ?? null) };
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
