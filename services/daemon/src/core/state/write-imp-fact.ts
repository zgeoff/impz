import invariant from 'tiny-invariant';
import { appendImpChange } from '../../platform/db/append-imp-change';
import { writeColdBootRow } from '../../platform/db/list-cold-boots';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { captureImpBefore } from '../../platform/db/observe-imp-writes';
import type { ImpDatabase } from '../../platform/db/open-database';
import { toImpRecord } from '../../platform/db/to-imp-record';
import type { ImpExpression, ImpFactDatabase, ImpUpdate } from '../../platform/db/types';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { KERNEL_OOPS_TRIGGER } from './constants';
import { decideImpChange } from './decide-imp-change';
import type {
  FaultWatch,
  FoundImpFact,
  ImpFact,
  ImpStateChange,
  ObservedImpFact,
  WriteWithFact,
} from './types';

export async function writeReboot(
  trx: ImpTransaction,
  id: string,
  at: number,
  watch: FaultWatch,
): Promise<ImpRecord> {
  const imp = await readImpById(trx, id);

  invariant(imp);

  if (!imp.hasOopsHold) {
    return imp;
  }

  if (watch.readFlag() !== 'clear') {
    const boot = watch.readCurrentBootId();

    if (boot === null || imp.oopsBootId === null || boot === imp.oopsBootId) {
      return imp;
    }
  }

  const change = decideImpChange(imp, { kind: 'rebooted', observed: imp });

  invariant(change?.reason);

  await captureImpBefore(trx, imp.id);

  const row = await trx
    .updateTable('imps')
    .set({
      oops_hold: 0,
      oops_boot_id: null,
      host_fault_boot_id: null,
      ...(imp.error === KERNEL_OOPS_TRIGGER && { error: null }),
    })
    .where('id', '=', imp.id)
    .returningAll()
    .executeTakeFirstOrThrow();

  return appendImpChange(trx, at, toImpRecord(row), { reason: change.reason });
}

export function commitImpFact(
  db: ImpDatabase,
  imp: Pick<ImpRecord, 'id' | 'state' | 'vmId'>,
  fact: FoundImpFact | ObservedImpFact,
  writeAlso?: WriteWithFact,
): Promise<ImpRecord | null> {
  return withImpTransaction(db, async (trx, at) => {
    const written = await writeImpFact(trx, { id: imp.id, at, fact: { ...fact, expected: imp } });

    if (written !== null) {
      await writeAlso?.(trx, at);
    }

    return written;
  });
}

export async function writeImpFact(
  trx: ImpTransaction,
  write: Readonly<{ id: string; at: number; fact: ImpFact }>,
): Promise<ImpRecord | null> {
  const id = write.id;
  const at = write.at;
  const fact = write.fact;

  const current = await trx
    .selectFrom('imps')
    .select([
      'state',
      'vm_id',
      'awake_since',
      'host_fault_boot_id',
      'oops_hold',
      'disk_bytes',
      'disk_grow_pending',
      'disk_changed_at_ms',
    ])
    .where('id', '=', id)
    .executeTakeFirst();

  if (!current) {
    return null;
  }

  const change = decideImpChange(
    {
      state: current.state,
      diskBytes: current.disk_bytes,
      isDiskGrowPending: current.disk_grow_pending === 1,
      vmId: current.vm_id,
      awakeSince: current.awake_since === null ? null : new Date(current.awake_since),
      oopsBootId: current.host_fault_boot_id,
      hasOopsHold: current.oops_hold === 1,
    },
    fact,
  );

  if (change === null) {
    return null;
  }

  // The fact writer alone can update the disk columns. This keeps Kysely on the caller's transaction.
  const writer = trx.$omitTables<'imps'>().$extendTables<Pick<ImpFactDatabase, 'imps'>>();

  if (change.disk !== undefined) {
    await captureImpBefore(trx, id);

    const row = await writer
      .updateTable('imps')
      .set({
        ...((fact.kind === 'disk-written' ||
          fact.kind === 'disk-made' ||
          change.disk.bytes !== current.disk_bytes ||
          (fact.kind === 'disk-fitted' && fact.vmID === null)) && { disk_changed_at_ms: at }),
        disk_bytes: change.disk.bytes,
        disk_grow_pending: change.disk.pending ? 1 : 0,
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();

    const sized = toImpRecord(row);

    return change.reason === null
      ? sized
      : appendImpChange(trx, at, sized, { reason: change.reason });
  }

  const values: ImpUpdate = { state: change.state };

  if (change.error !== undefined) {
    values.error = change.error;
  }

  if (change.oopsBootId !== undefined) {
    values.oops_hold = 1;
    values.oops_boot_id = change.oopsBootId;
    values.host_fault_boot_id = change.oopsBootId;
  }

  if (change.vmId !== undefined) {
    values.vm_id = change.vmId;
  }

  if (change.sleptAt !== undefined) {
    values.slept_at = change.sleptAt === null ? null : change.sleptAt.getTime();
  }

  if (change.firecrackerVersion !== undefined) {
    values.firecracker_version = change.firecrackerVersion;
  }

  await captureImpBefore(trx, id);

  if (fact.kind === 'disk-swapped') {
    values.disk_bytes = fact.diskBytes;
    values.disk_grow_pending = 0;
    values.identity_reset_pending = fact.needsNewIdentity ? 1 : 0;
  }

  if (fact.kind === 'received' && fact.isWarm) {
    values.trust_pending = 1;
  }

  if (fact.kind === 'running' && fact.how === 'booted') {
    if (fact.bootID !== null) {
      await writeColdBootRow(trx, id, { bootId: fact.bootID, at: new Date(at), cause: fact.cause });
    }

    values.disk_grow_pending = 0;

    if (fact.identityReset) {
      values.identity_reset_pending = 0;
    }
  }

  // the cause of the next cold boot goes once a guest runs, and after its boot has read it
  if (fact.kind === 'running') {
    values.next_boot_cause = null;
  }

  if (
    ((current.vm_id !== null || current.state === 'running') && change.vmId === null) ||
    ((fact.kind === 'stopped' || fact.kind === 'sleeping') &&
      (fact.how === 'memory-gone' || fact.how === 'memory-kept') &&
      (fact.vmID !== null || fact.unexpected === true)) ||
    (fact.kind === 'sleeping' && fact.how === undefined) ||
    fact.kind === 'disk-swapped' ||
    fact.kind === 'received' ||
    (fact.kind === 'failed' && fact.endedVM !== undefined && fact.survivor === null)
  ) {
    values.disk_changed_at_ms = at;
  }

  const row = await writer
    .updateTable('imps')
    .set((eb) => ({
      ...values,
      ...(fact.kind !== 'received' && buildAwakeValues(eb, change, at)),
      ...(change.reason === 'booted' && {
        last_active_at: eb.fn<number>('max', ['last_active_at', eb.val(at)]),
      }),
      ...buildBootCauseValues(change),
    }))
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();

  const record = toImpRecord(row);

  return change.reason === null || fact.kind === 'received'
    ? record
    : appendImpChange(trx, at, record, {
        ...change,
        reason: change.reason,
        ...(fact.kind === 'sleeping' &&
          fact.how === undefined &&
          fact.vmID !== null && { sleepVMID: fact.vmID }),
      });
}

function buildAwakeValues(eb: ImpExpression, change: Readonly<ImpStateChange>, now: number) {
  if (change.state === 'running') {
    const isWake = change.reason === 'woke' || change.countsWake === true;

    return {
      awake_since: eb.fn.coalesce('awake_since', eb.val(now)),
      ...(isWake && { wake_count: eb('wake_count', '+', 1) }),
    };
  }

  const until = change.awakeUntil?.getTime() ?? now;

  // an imp with no awake_since adds nothing
  const awakeFor = eb(eb.val(until), '-', eb.ref('awake_since'));

  // oxlint-disable-next-line promise/prefer-await-to-then -- Kysely's case builder names its branch then
  const counted = eb.case().when(awakeFor, '>', 0).then(awakeFor).else(0).end();

  return {
    awake_ms: eb('awake_ms', '+', counted),
    awake_since: null,
  };
}

function buildBootCauseValues(change: Readonly<ImpStateChange>) {
  return change.nextBootCause === undefined ? {} : { next_boot_cause: change.nextBootCause };
}
