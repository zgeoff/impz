import type {
  EgressPolicy,
  ImpKind,
  ImpState,
  MoveState,
  PrincipalId,
  PublicAuth,
} from '@impz/api';
import { sql } from 'kysely';
import { allocateSlot } from './allocate-slot';
import { appendImpChange } from './append-imp-change';
import { appendImpEvent } from './append-imp-event';
import { buildImpDiskHolder } from './build-imp-disk-holder';
import { MOVE_TRANSITIONS } from './move-transitions';
import type { ImpDatabase, ImpQueries } from './open-database';
import { readSlotReservation } from './read-move-ticket';
import { requireFreeHostLabel } from './require-free-host-label';
import { requireTransition } from './require-transition';
import type { ServicePorts } from './service-ports-schema';
import { SlotTakenError } from './slot-taken-error';
import { toImpClash } from './to-imp-clash';
import { toImpRecord } from './to-imp-record';
import type { LiveCheck } from './types';
import { withImpTransaction } from './with-imp-transaction';
import type { ImpTransaction } from './with-imp-transaction';
import { writeTicketsCommitted } from './write-tickets-committed';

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
  readonly holdUntil: Date | null;
  readonly error: string | null;

  readonly hasOopsHold: boolean;

  readonly oopsBootId: string | null;
  readonly vmId: string | null;
  readonly firecrackerVersion: string | null;
  readonly httpPort: number;
  readonly diskBytes: number;
  readonly isDiskGrowPending: boolean;

  readonly publicAuth: PublicAuth | null;
  readonly cpu: CpuSettings;
  readonly wakeCount: number;

  readonly jailUid: number | null;

  readonly awakeMs: number;
  readonly awakeSince: Date | null;

  readonly isIdentityResetPending: boolean;

  readonly isBackedUp: boolean;

  readonly isTrustPending: boolean;

  readonly moveState: MoveState | null;

  // the move ticket whose receive created this staged imp; null once it is committed
  readonly moveTicketId: string | null;

  // null for an imp made before owners, or by impd itself
  readonly owner: PrincipalId | null;
  readonly project: string | null;
  readonly labels: Readonly<Record<string, string>>;

  // the services with an address of their own, each with the port it leads to
  readonly servicePorts: ServicePorts;
}

export interface NewImp {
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

  readonly egress?: EgressPolicy;
  readonly cpu?: CpuSettings;
  readonly isIdentityResetPending?: boolean;

  // the row of a memory fork, which its operation turns into a sleeping imp
  readonly isMemoryForkPending?: boolean;

  readonly isBackedUp?: boolean;

  readonly networkIds?: readonly string[];

  readonly moveState?: MoveState;

  // the move ticket that stages the imp, written in the insert so no other ticket can claim it
  readonly moveTicketId?: string;

  readonly kind?: ImpKind;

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

async function writeImpRow(
  db: ImpTransaction,
  imp: NewImp,
  at: number,
  onInserted?: FreeSlots['onInserted'],
): Promise<ImpRecord> {
  const project = imp.project ?? null;

  await requireFreeHostLabel(db, { project, name: imp.name, servicePorts: imp.servicePorts ?? {} });

  const jailUid = await allocateJailUid(db);

  const row = await db
    .insertInto('imps')
    .values({
      id: imp.id ?? Bun.randomUUIDv7(),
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
      ...(imp.isIdentityResetPending === true && { identity_reset_pending: 1 }),
      ...(imp.isMemoryForkPending === true && { memory_fork_pending: 1 }),
      ...(imp.isBackedUp === false && { backup: 0 }),
      ...(imp.egress !== undefined && {
        egress_policy: imp.egress.mode,
        egress_allow: JSON.stringify(imp.egress.allow),
      }),
      ...(imp.cpu !== undefined && { cpu_limit: imp.cpu.limit, cpu_weight: imp.cpu.weight }),
      ...(imp.moveState !== undefined && { move_state: imp.moveState }),
      ...(imp.moveTicketId !== undefined && { move_ticket_id: imp.moveTicketId }),
      ...(imp.kind !== undefined && { kind: imp.kind }),
      owner_iss: imp.owner?.iss ?? null,
      owner_sub: imp.owner?.sub ?? null,
      project: imp.project ?? null,
      ...(imp.labels !== undefined && { labels: JSON.stringify(imp.labels) }),
      ...(imp.servicePorts !== undefined && { service_ports: JSON.stringify(imp.servicePorts) }),
      created_at: at,
      last_active_at: at,
      jail_uid: jailUid,
    })
    .returningAll()
    .executeTakeFirstOrThrow()
    .catch((error: unknown) => {
      throw toImpClash(error) ?? error;
    });

  if (imp.networkIds !== undefined && imp.networkIds.length > 0) {
    await db
      .insertInto('network_members')
      .values(imp.networkIds.map((networkId) => ({ network_id: networkId, imp_id: row.id })))
      .execute();
  }

  const created = toImpRecord(row);

  await onInserted?.(db, created);
  await appendImpEvent(db, { ev: 'ImpAdded', imp: created }, at);

  return created;
}

interface FreeSlots {
  readonly count: number;

  // runs in the transaction that inserts the row, so the holds on the imp's artifacts commit with it
  readonly onInserted?: (trx: ImpTransaction, imp: ImpRecord) => Promise<void>;
  readonly findIp: (slot: number) => string;

  readonly slot?: number | undefined;

  readonly now?: () => number;

  // the move ticket whose reservation the named slot is; any other live ticket on it refuses
  readonly ownTicketId?: string | undefined;

  // the check of the caller's credential, which the transaction runs before anything else
  readonly check?: LiveCheck | undefined;
}

export function createImpInFreeSlot(
  db: ImpDatabase,
  imp: Omit<NewImp, 'slot' | 'ip'>,
  slots: FreeSlots,
): Promise<ImpRecord> {
  return withImpTransaction(db, async (trx, at) => {
    await slots.check?.(trx);

    if (slots.slot === undefined) {
      const slot = await allocateSlot(trx, slots.count, slots.now?.() ?? at);

      return writeImpRow(trx, { ...imp, slot, ip: slots.findIp(slot) }, at, slots.onInserted);
    }

    const holder = await trx
      .selectFrom('imps')
      .select('id')
      .where('slot', '=', slots.slot)
      .executeTakeFirst();

    const lease = await trx
      .selectFrom('slot_leases')
      .select('slot')
      .where('slot', '=', slots.slot)
      .executeTakeFirst();

    const now = slots.now?.() ?? at;

    const reserved = await readSlotReservation(trx, slots.slot, now, slots.ownTicketId);

    if (
      holder !== undefined ||
      lease !== undefined ||
      reserved !== undefined ||
      slots.slot >= slots.count
    ) {
      throw new SlotTakenError(slots.slot);
    }

    return writeImpRow(
      trx,
      { ...imp, slot: slots.slot, ip: slots.findIp(slots.slot) },
      at,
      slots.onInserted,
    );
  });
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

export async function countImpsByState(db: ImpDatabase): Promise<Map<ImpState, number>> {
  const rows = await db
    .selectFrom('imps')
    .select((eb) => ['state', eb.fn.countAll<number>().as('count')])
    .groupBy('state')
    .execute();

  return new Map(rows.map((row) => [row.state, row.count]));
}

// `check` runs first in the transaction, so a commit by a caller whose key was removed writes
// nothing.
export function updateImpCommitted(
  db: ImpDatabase,
  id: string,
  committedAt: number,
  options: Readonly<{ isWarm?: boolean; check?: LiveCheck }> = {},
): Promise<ImpRecord> {
  const isWarm = options.isWarm ?? false;

  return withImpTransaction(db, async (trx, at) => {
    await options.check?.(trx);

    if (isWarm) {
      const received = await trx
        .selectFrom('imps')
        .select('state')
        .where('id', '=', id)
        .executeTakeFirstOrThrow();

      requireTransition(received.state, 'sleeping', 'commit a warm move', 'warm move');
    }

    const staged = await trx
      .selectFrom('imps')
      .select('move_ticket_id')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();

    const updated = await trx
      .updateTable('imps')
      .set({
        move_state: null,
        move_ticket_id: null,
        ...(isWarm && { state: 'sleeping', slept_at: committedAt, trust_pending: 1 }),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();

    await writeTicketsCommitted(trx, { impId: id, ticketId: staged.move_ticket_id, committedAt });

    return appendImpChange(trx, at, toImpRecord(updated), { reason: 'updated' });
  });
}

export async function removeTrustPending(db: ImpDatabase, id: string): Promise<ImpRecord> {
  const row = await db
    .updateTable('imps')
    .set({ trust_pending: 0 })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();

  return toImpRecord(row);
}

export function updateImpMove(
  db: ImpDatabase,
  id: string,
  moveState: MoveState | null,
): Promise<ImpRecord> {
  return withImpTransaction(db, (trx, at) => writeImpMove(trx, at, id, moveState));
}

// updateImpMove inside a transaction that the caller owns, so a move mark goes with other writes
export async function writeImpMove(
  trx: ImpTransaction,
  at: number,
  id: string,
  moveState: MoveState | null,
): Promise<ImpRecord> {
  const current = await trx
    .selectFrom('imps')
    .select('move_state')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

  const from = current.move_state;
  const isListed = MOVE_TRANSITIONS.some(([each, next]) => each === from && next === moveState);

  if (from !== moveState && !isListed) {
    throw new Error(
      `imp ${id}: the move mark cannot go from ${String(from)} to ${String(moveState)}`,
    );
  }

  const row = await trx
    .updateTable('imps')
    .set({ move_state: moveState })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();

  return appendImpChange(trx, at, toImpRecord(row), { reason: 'updated' });
}

export async function updateImpActivity(db: ImpDatabase, id: string, at: Date): Promise<void> {
  const row = db.updateTable('imps').where('id', '=', id);
  const time = at.getTime();

  await row.where('last_active_at', '<', time).set({ last_active_at: time }).execute();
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

export async function updateImpRequest(db: ImpDatabase, id: string, at: Date): Promise<void> {
  const atMs = at.getTime();

  // the proxy and the idle loop write at once, and the idle loop reads its time before it awaits
  // the guest, so an older time can land after a newer one
  await db
    .updateTable('imps')
    .set((eb) => {
      const requestedAt = eb.fn.coalesce('last_request_at', eb.val(0));

      return {
        last_active_at: eb
          .case()
          .when('last_active_at', '>=', atMs)
          .then(eb.ref('last_active_at'))
          .else(atMs)
          .end(),
        last_request_at: eb.case().when(requestedAt, '>=', atMs).then(requestedAt).else(atMs).end(),
      };
    })
    .where('id', '=', id)
    .execute();
}

export function updateImpDisk(
  db: ImpDatabase,
  id: string,
  disk: Readonly<{ diskBytes: number; isGrowPending: boolean }>,
): Promise<ImpRecord> {
  return withImpTransaction(db, async (trx, at) => {
    const before = await readImpById(trx, id);

    const row = await trx
      .updateTable('imps')
      .set({ disk_bytes: disk.diskBytes, disk_grow_pending: disk.isGrowPending ? 1 : 0 })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();

    const sized = toImpRecord(row);

    if (before?.diskBytes === sized.diskBytes) {
      return sized;
    }

    return appendImpChange(trx, at, sized, { reason: 'resized' });
  });
}

// A lease with no end counts as one that ends at the last time a Date holds.
const NO_END_MS = 8_640_000_000_000_000;

// Run it in the lease write's transaction.
export async function updateImpHold(db: ImpQueries, id: string): Promise<ImpRecord> {
  const row = await db
    .updateTable('imps')
    .set((eb) => ({
      hold_until: eb
        .selectFrom('imp_leases')
        .select((inner) => inner.fn.max(inner.fn.coalesce('until', sql.lit(NO_END_MS))).as('end'))
        .where('imp_id', '=', id),
    }))
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();

  return toImpRecord(row);
}

export interface StoredPublicAuth {
  readonly auth: PublicAuth;
  readonly user: string | null;
  readonly hash: string | null;
}

export function updateImpExposure(
  db: ImpDatabase,
  id: string,
  exposure: StoredPublicAuth | null,
  check?: (trx: ImpQueries) => Promise<void>,
): Promise<ImpRecord | undefined> {
  return withImpTransaction(db, async (trx, at) => {
    await check?.(trx);

    const row = await trx
      .updateTable('imps')
      .set({
        exposure: exposure === null ? 'tailnet' : 'public',
        public_auth: exposure?.auth ?? null,
        public_user: exposure?.user ?? null,
        public_hash: exposure?.hash ?? null,
      })
      .where('id', '=', id)
      .where('move_state', 'is', null)
      .returningAll()
      .executeTakeFirst();

    return row === undefined
      ? undefined
      : appendImpChange(trx, at, toImpRecord(row), { reason: 'exposed' });
  });
}

export function removeImp(db: ImpDatabase, id: string): Promise<boolean> {
  return withImpTransaction(db, (trx, at) => removeImpRow(trx, id, at));
}

export async function removeImpRow(trx: ImpTransaction, id: string, at: number): Promise<boolean> {
  const row = await trx.deleteFrom('imps').where('id', '=', id).returningAll().executeTakeFirst();

  if (row === undefined) {
    return false;
  }

  // the imp's labels and its holds go with its row, so retention takes each artifact that
  // nothing else keeps
  await trx.deleteFrom('artifact_tags').where('scope', '=', `imp:${id}`).execute();

  await trx
    .deleteFrom('artifact_holders')
    .where('holder', 'in', [`imp:${id}`, buildImpDiskHolder(id)])
    .execute();

  await appendImpEvent(trx, { ev: 'ImpRemoved', imp: toImpRecord(row) }, at);

  return true;
}

export async function removeIdentityReset(db: ImpQueries, id: string): Promise<ImpRecord> {
  const row = await db
    .updateTable('imps')
    .set({ identity_reset_pending: 0 })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();

  return toImpRecord(row);
}

// The IDs of the `creating` imps that a memory fork's operation is to turn into sleeping ones.
export async function readMemoryForkPendingIds(db: ImpQueries): Promise<ReadonlySet<string>> {
  const rows = await db
    .selectFrom('imps')
    .select('id')
    .where('memory_fork_pending', '=', 1)
    .where('state', '=', 'creating')
    .execute();

  return new Set(rows.map((row) => row.id));
}

export async function removeMemoryForkPending(db: ImpQueries, id: string): Promise<void> {
  await db.updateTable('imps').set({ memory_fork_pending: 0 }).where('id', '=', id).execute();
}
