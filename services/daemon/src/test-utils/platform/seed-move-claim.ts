import type { MoveState } from '@impz/api';
import { buildSeedClaimColumns } from '@impz/testing/stand-in/build-seed-claim';
import invariant from 'tiny-invariant';
import { appendImpChange } from '../../platform/db/append-imp-change';
import { readImpById } from '../../platform/db/list-imps';
import { captureImpBefore } from '../../platform/db/observe-imp-writes';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readOpenSendTicket } from '../../platform/db/read-send-ticket';
import { toImpRecord } from '../../platform/db/to-imp-record';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

export function updateImpMove(db: ImpDatabase, id: string, state: MoveState | null) {
  return withImpTransaction(db, (trx, at) => seedMoveClaim(trx, at, id, state));
}

// With no ticket on record, `sending` is the claim of a start whose operation is `seed`.
export async function seedMoveClaim(
  trx: ImpTransaction,
  at: number,
  id: string,
  state: MoveState | null,
) {
  const current = await readImpById(trx, id);

  invariant(current);

  await captureImpBefore(trx, id);

  const ticket = await readOpenSendTicket(trx, id);

  const ticketId = state === 'receiving' ? (current.moveTicketId ?? undefined) : ticket?.id;

  const fields =
    state === null
      ? {
          claim_feature: null,
          claim_key: null,
          claim_owner_may: null,
          claim_hidden: null,
          claim_refusal: null,
        }
      : buildSeedClaimColumns(id, current.name, state, ticketId);

  const row = await trx
    .updateTable('imps')
    .set(fields)
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();

  return appendImpChange(trx, at, toImpRecord(row), { reason: 'updated' });
}
