import type { ImpState, PrincipalId } from '@impz/api';
import { appendImpChange } from './append-imp-change';
import { appendImpEvent } from './append-imp-event';
import { captureImpBefore, writeObservedImp } from './observe-imp-writes';
import type { ImpDatabase, ImpQueries } from './open-database';
import { requireFreeHostLabel } from './require-free-host-label';
import type { ServicePorts } from './service-ports-schema';
import type { ClaimView, ImpClaimColumns } from './to-imp-claim';
import { toImpClash } from './to-imp-clash';
import { toImpRecord } from './to-imp-record';
import type { MoveState } from './to-move-claim';
import type { ImpKind } from './types';
import { withImpTransaction } from './with-imp-transaction';
import type { ImpTransaction } from './with-imp-transaction';

export interface CpuSettings {
  readonly limit: number | null;
  readonly weight: number;
}

export interface ImpRecord {
  readonly id: string;
  readonly name: string;

  // the name the imp was made from; null when the imp predates names
  readonly imageName: string | null;

  // the artifact whose files the imp's disk was cloned from; null when none matched its digest
  readonly imageArtifactId: string | null;
  readonly imageDigest: string;
  readonly state: ImpState;
  readonly kind: ImpKind;
  readonly vcpus: number;
  readonly memoryMib: number;

  readonly maxMemoryMib: number;
  readonly slot: number;
  readonly ip: string;
  readonly createdAt: Date;
  readonly lastActiveAt: Date;

  // null until the first request through the wake proxy
  readonly lastRequestAt: Date | null;
  readonly sleptAt: Date | null;
  readonly sleepVMID?: string | null | undefined;
  readonly holdUntil: Date | null;
  readonly error: string | null;

  readonly hasOopsHold: boolean;

  readonly oopsBootId: string | null;
  readonly vmId: string | null;
  readonly firecrackerVersion: string | null;
  readonly httpPort: number;
  readonly diskBytes: number;
  readonly diskChangedAtMs: number | null;
  readonly isDiskGrowPending: boolean;

  readonly cpu: CpuSettings;
  readonly wakeCount: number;

  readonly jailUid: number | null;

  readonly awakeMs: number;
  readonly awakeSince: Date | null;

  readonly isIdentityResetPending: boolean;

  readonly isBackedUp: boolean;

  readonly moveState: MoveState | null;

  // the move ticket whose receive created this staged imp; null once it is committed
  readonly moveTicketId: string | null;
  readonly claim?: ClaimView | undefined;

  // null for an imp made before owners, or by impd itself
  readonly owner: PrincipalId | null;
  readonly project: string | null;
  readonly labels: Readonly<Record<string, string>>;

  // the services with an address of their own, each with the port it leads to
  readonly servicePorts: ServicePorts;
}

export interface NewImp {
  readonly claimColumns?: ImpClaimColumns;
  readonly id?: string;
  readonly name: string;
  readonly imageName: string;
  readonly imageArtifactId: string | null;
  readonly imageDigest: string;
  readonly vcpus: number;
  readonly memoryMib: number;

  readonly maxMemoryMib?: number;
  readonly slot: number;
  readonly ip: string;
  readonly httpPort?: number;

  readonly diskBytes?: number;
  readonly isDiskGrowPending?: boolean;

  readonly cpu?: CpuSettings;
  readonly isIdentityResetPending?: boolean;
  readonly isBackedUp?: boolean;

  readonly owner?: PrincipalId | null;
  readonly project?: string | null;
  readonly labels?: Readonly<Record<string, string>>;
  readonly servicePorts?: ServicePorts;
}

// far above any account in the host image; an imp keeps its uid for life
/* @internal */
export const JAIL_UIDS = { first: 900_000, count: 65_536 } as const;
export const TEMPLATE_BUILD_UID = JAIL_UIDS.first - 1;

export async function listImps(db: ImpQueries): Promise<ImpRecord[]> {
  const rows = await db.selectFrom('imps').selectAll().orderBy('name').execute();

  return rows.map((row) => toImpRecord(row));
}

async function allocateJailUid(db: ImpQueries): Promise<number> {
  const rows = await db
    .selectFrom('imps')
    .select('jail_uid')
    .where('jail_uid', 'is not', null)
    .orderBy('jail_uid')
    .execute();

  let uid = JAIL_UIDS.first;

  for (const row of rows) {
    if (row.jail_uid !== uid) {
      break;
    }

    uid += 1;
  }

  if (uid >= JAIL_UIDS.first + JAIL_UIDS.count) {
    throw new Error(`every one of the ${String(JAIL_UIDS.count)} jail uids is taken`);
  }

  return uid;
}

export function createImp(db: ImpDatabase, imp: NewImp): Promise<ImpRecord> {
  return withImpTransaction(db, (trx, at) => writeImpRow(trx, imp, at));
}

export async function writeImpRow(
  db: ImpTransaction,
  imp: NewImp,
  at: number,
  onInserted?: (trx: ImpTransaction, imp: ImpRecord) => Promise<void>,
): Promise<ImpRecord> {
  const project = imp.project ?? null;

  await requireFreeHostLabel(db, { project, name: imp.name, servicePorts: imp.servicePorts ?? {} });

  const jailUid = await allocateJailUid(db);

  const id = imp.id ?? Bun.randomUUIDv7();

  await captureImpBefore(db, id);

  const row = await db
    .insertInto('imps')
    .values({
      id,
      name: imp.name,
      image_name: imp.imageName,
      image_artifact_id: imp.imageArtifactId,
      image_digest: imp.imageDigest,
      state: 'creating',
      vcpus: imp.vcpus,
      memory_mib: imp.memoryMib,
      max_memory_mib:
        imp.maxMemoryMib === undefined || imp.maxMemoryMib === imp.memoryMib
          ? null
          : imp.maxMemoryMib,
      slot: imp.slot,
      ip: imp.ip,
      ...(imp.httpPort !== undefined && { http_port: imp.httpPort }),
      ...(imp.diskBytes !== undefined && { disk_bytes: imp.diskBytes }),
      ...(imp.isDiskGrowPending === true && { disk_grow_pending: 1 }),
      ...(imp.isIdentityResetPending === true && { identity_reset_pending: 1 }),
      ...(imp.isBackedUp === false && { backup: 0 }),
      ...(imp.cpu !== undefined && { cpu_limit: imp.cpu.limit, cpu_weight: imp.cpu.weight }),
      ...imp.claimColumns,
      owner_iss: imp.owner?.iss ?? null,
      owner_sub: imp.owner?.sub ?? null,
      project: imp.project ?? null,
      ...(imp.labels !== undefined && { labels: JSON.stringify(imp.labels) }),
      ...(imp.servicePorts !== undefined && { service_ports: JSON.stringify(imp.servicePorts) }),
      created_at: at,
      disk_changed_at_ms: at,
      last_active_at: at,
      jail_uid: jailUid,
    })
    .returningAll()
    .executeTakeFirstOrThrow()
    .catch((error: unknown) => {
      throw toImpClash(error) ?? error;
    });

  const created = toImpRecord(row);

  await onInserted?.(db, created);
  await appendImpEvent(db, { ev: 'ImpAdded', imp: created }, at);

  return created;
}

// A bare name addresses an imp that is in no project; a project's imps, which may share that name,
// are reached by ID.
export async function readImpByName(db: ImpQueries, name: string): Promise<ImpRecord | undefined> {
  const row = await db
    .selectFrom('imps')
    .selectAll()
    .where('name', '=', name)
    .where('project', 'is', null)
    .executeTakeFirst();

  return row === undefined ? undefined : toImpRecord(row);
}

export async function readImpById(db: ImpQueries, id: string): Promise<ImpRecord | undefined> {
  const row = await db.selectFrom('imps').selectAll().where('id', '=', id).executeTakeFirst();

  return row === undefined ? undefined : toImpRecord(row);
}

export function updateImpActivity(db: ImpDatabase, id: string, at: Date): Promise<void> {
  return writeObservedImp(db, id, async (trx) => {
    const time = at.getTime();
    const row = trx.updateTable('imps').where('id', '=', id);

    await row.where('last_active_at', '<', time).set({ last_active_at: time }).execute();
  });
}

export function updateImpAddress(db: ImpDatabase, id: string, ip: string): Promise<ImpRecord> {
  return withImpTransaction(db, async (trx, at) => {
    const row = await trx
      .updateTable('imps')
      .set({ ip })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();

    return appendImpChange(trx, at, toImpRecord(row), { reason: 'updated' });
  });
}

export function updateImpRequest(db: ImpDatabase, id: string, at: Date): Promise<void> {
  return writeObservedImp(db, id, async (trx) => {
    const time = at.getTime();

    // An idle pass may arrive after a newer request through the proxy.
    await trx
      .updateTable('imps')
      .set((eb) => ({
        last_active_at: eb.fn<number>('max', ['last_active_at', eb.val(time)]),
        last_request_at: eb.fn<number>('max', [
          eb.fn.coalesce('last_request_at', eb.val(0)),
          eb.val(time),
        ]),
      }))
      .where('id', '=', id)
      .execute();
  });
}

export function removeIdentityReset(
  db: ImpDatabase | ImpTransaction,
  id: string,
): Promise<ImpRecord> {
  return writeObservedImp(db, id, async (trx) => {
    const row = await trx
      .updateTable('imps')
      .set({ identity_reset_pending: 0 })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();

    return toImpRecord(row);
  });
}
