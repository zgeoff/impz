import type { ColdBootCause, ImpChangeReason, ImpEventDetail, ImpState } from '@impz/api';
import { appendImpChange } from '../../platform/db/append-imp-change';
import type { ImpRecord } from '../../platform/db/list-imps';
import { captureImpBefore } from '../../platform/db/observe-imp-writes';
import type { ImpDatabase } from '../../platform/db/open-database';
import { toImpRecord } from '../../platform/db/to-imp-record';
import type { ImpExpression, ImpUpdate } from '../../platform/db/types';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { requireTransition } from './require-transition';
import type { TransitionVia } from './require-transition';

export interface ImpStateChange {
  readonly vmId?: string | null;
  readonly reason: ImpChangeReason;
  readonly detail?: ImpEventDetail;
  readonly state: ImpState;
  readonly error?: string | null;

  readonly hasOopsHold?: boolean;
  readonly oopsBootId?: string | null;
  readonly sleptAt?: Date | null;
  readonly firecrackerVersion?: string | null;

  readonly countsWake?: boolean;

  readonly awakeUntil?: Date;

  readonly nextBootCause?: Extract<ColdBootCause, 'recovery' | 'wake_fallback'>;

  // the kind of action that makes an edge legal, when the state change is not an ordinary one
  readonly via?: TransitionVia;
}

interface ImpStateWrite {
  readonly id: string;

  // impd's clock as the transaction starts, the time of its events
  readonly at: number;
  readonly change: Readonly<ImpStateChange> | ((imp: ImpStateExpected) => ImpStateChange | null);
  readonly expected?: Readonly<ImpStateExpected> | undefined;
}

interface ImpStateExpected {
  readonly state: ImpState;
  readonly vmId: string | null;
}

export async function updateImpState(
  db: ImpDatabase,
  id: string,
  change: Readonly<ImpStateChange>,
): Promise<ImpRecord>;

export async function updateImpState(
  db: ImpDatabase,
  id: string,
  change: Readonly<ImpStateChange>,
  expected: Readonly<ImpStateExpected>,
): Promise<ImpRecord | undefined>;

export async function updateImpState(
  db: ImpDatabase,
  id: string,
  change: Readonly<ImpStateChange>,
  expected?: Readonly<ImpStateExpected>,
): Promise<ImpRecord | undefined> {
  const changed = await withImpTransaction(db, (trx, at) =>
    writeImpStateChange(trx, { id, at, change, expected }),
  );

  if (changed !== null) {
    return changed;
  }

  if (expected === undefined) {
    throw buildNotFoundError('imp', id);
  }

  return undefined;
}

// The change inside a transaction that the caller runs and commits, as a durable step's write does.
// Returns null when the imp is gone or does not match what the caller expected.
export async function writeImpStateChange(
  trx: ImpTransaction,
  write: Readonly<ImpStateWrite>,
): Promise<ImpRecord | null> {
  const id = write.id;
  const at = write.at;
  const expected = write.expected;

  const current = await trx
    .selectFrom('imps')
    .select(['state', 'vm_id'])
    .where('id', '=', id)
    .executeTakeFirst();

  if (current === undefined) {
    return null;
  }

  if (
    expected !== undefined &&
    (current.state !== expected.state || current.vm_id !== expected.vmId)
  ) {
    return null;
  }

  const change =
    typeof write.change === 'function'
      ? write.change({ state: current.state, vmId: current.vm_id })
      : write.change;

  if (change === null) {
    return null;
  }

  const values: ImpUpdate = { state: change.state };

  if (change.error !== undefined) {
    values.error = change.error;
  }

  if (change.error !== undefined || change.hasOopsHold !== undefined) {
    values.oops_hold = change.hasOopsHold === true ? 1 : 0;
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

  if (change.state !== current.state) {
    requireTransition(current.state, change.state, `move to ${change.state}`, change.via);
  }

  await captureImpBefore(trx, id);

  const row = await trx
    .updateTable('imps')
    .set((eb) => ({
      ...values,
      ...buildAwakeValues(eb, change, at),
      ...buildBootCauseValues(change),
    }))
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();

  return appendImpChange(trx, at, toImpRecord(row), change);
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
