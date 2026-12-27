import { appendImpChange } from '../../platform/db/append-imp-change';
import type { ImpRecord } from '../../platform/db/list-imps';
import { captureImpBefore } from '../../platform/db/observe-imp-writes';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpMove } from '../../platform/db/read-imp-move';
import { toImpRecord } from '../../platform/db/to-imp-record';
import type { LiveCheck } from '../../platform/db/types';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { writeTicketsCommitted } from '../../platform/db/write-tickets-committed';
import { requireTransition } from './require-transition';

// `check` runs first in the transaction, so a commit by a caller whose key was removed writes
// nothing.
export function updateImpCommitted(
  db: ImpDatabase,
  id: string,
  committedAt: number,
  options: Readonly<{ isWarm?: boolean; check?: LiveCheck }> = {},
): Promise<ImpRecord> {
  return withImpTransaction(db, async (trx, at) => {
    await options.check?.(trx);

    const staged = await readImpMove(trx, id);

    const isWarm = options.isWarm === true;

    if (isWarm) {
      requireTransition(staged.state, 'sleeping', 'commit a warm move', 'warm move');
    }

    await captureImpBefore(trx, id);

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
