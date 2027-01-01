import { buildSeedClaimColumns } from '@impz/testing/stand-in/build-seed-claim';
import type { MoveState } from '@impz/testing/stand-in/build-seed-claim';
import invariant from 'tiny-invariant';
import { appendImpChange } from '../../core/events/append-imp-change';
import { readImpById } from '../../core/rows/list-imps';
import { captureImpBefore } from '../../core/rows/observe-imp-writes';
import { toImpRecord } from '../../core/rows/to-imp-record';
import { withImpTransaction } from '../../core/rows/with-imp-transaction';
import type { ImpDatabase, ImpTransaction } from '../../platform/db/open-database';

export function updateImpMove(db: ImpDatabase, id: string, state: MoveState | null) {
  return withImpTransaction(db, (trx, at) => seedMoveClaim(trx, at, id, state));
}

export async function seedMoveClaim(
  trx: ImpTransaction,
  at: number,
  id: string,
  state: MoveState | null,
) {
  const current = await readImpById(trx, id);

  invariant(current);

  await captureImpBefore(trx, id);

  const fields =
    state === null
      ? {
          claim_feature: null,
          claim_key: null,
          claim_owner_may: null,
          claim_hidden: null,
          claim_refusal: null,
        }
      : buildSeedClaimColumns(id, current.name, state);

  const row = await trx
    .updateTable('imps')
    .set(fields)
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();

  return appendImpChange(trx, at, toImpRecord(row), { reason: 'updated' });
}
