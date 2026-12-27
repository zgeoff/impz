import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpMove } from '../../platform/db/read-imp-move';
import type { LiveCheck } from '../../platform/db/types';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { writeTicketsCommitted } from '../../platform/db/write-tickets-committed';
import { writeImpFact } from './write-imp-fact';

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

    const updated = await writeImpFact(trx, {
      id,
      at,
      fact: { kind: 'received', isWarm, committedAt },
    });

    invariant(updated);

    await writeTicketsCommitted(trx, { impId: id, ticketId: staged.move_ticket_id, committedAt });

    return updated;
  });
}
