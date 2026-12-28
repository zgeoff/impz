import { appendImpChange } from '../../platform/db/append-imp-change';
import { writeColdBootRow } from '../../platform/db/list-cold-boots';
import type { ImpRecord } from '../../platform/db/list-imps';
import { captureImpBefore } from '../../platform/db/observe-imp-writes';
import type { ImpDatabase } from '../../platform/db/open-database';
import { toImpRecord } from '../../platform/db/to-imp-record';
import type { ImpExpression, ImpUpdate } from '../../platform/db/types';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { decideImpChange } from './decide-imp-change';
import type { ImpFact, ImpStateChange, ObservedImpFact } from './types';

export function commitImpFact(
  db: ImpDatabase,
  imp: Pick<ImpRecord, 'id' | 'state' | 'vmId'>,
  fact: ObservedImpFact,
): Promise<ImpRecord | null> {
  return withImpTransaction(db, (trx, at) =>
    writeImpFact(trx, { id: imp.id, at, fact: { ...fact, expected: imp } }),
  );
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
      'oops_boot_id',
      'oops_hold',
      'disk_bytes',
      'disk_grow_pending',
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
      oopsBootId: current.oops_boot_id,
      hasOopsHold: current.oops_hold === 1,
    },
    fact,
  );

  if (change === null) {
    return null;
  }

  if (change.disk !== undefined) {
    await captureImpBefore(trx, id);

    const row = await trx
      .updateTable('imps')
      .set({ disk_bytes: change.disk.bytes, disk_grow_pending: change.disk.pending ? 1 : 0 })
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

  if (change.hasOopsHold !== undefined) {
    values.oops_hold = change.hasOopsHold ? 1 : 0;
  }

  if (change.oopsBootId !== undefined) {
    values.oops_boot_id = change.oopsBootId;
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

  if (fact.kind === 'received') {
    values.move_state = null;
    values.move_ticket_id = null;

    if (fact.isWarm) {
      values.trust_pending = 1;
    }
  }

  if (fact.kind === 'booted') {
    if (fact.bootID !== null) {
      await writeColdBootRow(trx, id, { bootId: fact.bootID, at: new Date(at), cause: fact.cause });
    }

    values.next_boot_cause = null;
    values.disk_grow_pending = 0;

    if (fact.identityReset) {
      values.identity_reset_pending = 0;
    }
  }

  if (fact.kind === 'booted' || fact.kind === 'running') {
    values.oops_hold = 0;
    values.oops_boot_id = null;
  }

  const row = await trx
    .updateTable('imps')
    .set((eb) => ({
      ...values,
      ...(fact.kind !== 'received' && buildAwakeValues(eb, change, at)),
      ...(fact.kind === 'booted' && {
        last_active_at: eb.fn<number>('max', ['last_active_at', eb.val(at)]),
      }),
      ...buildBootCauseValues(change),
    }))
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();

  const record = toImpRecord(row);

  return change.reason === null
    ? record
    : appendImpChange(trx, at, record, { ...change, reason: change.reason });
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
