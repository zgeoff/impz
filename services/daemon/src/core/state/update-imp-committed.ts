import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { writeImpFact } from './write-imp-fact';

// The caller checks its authority before the state change and completes its own writes in the
// same transaction.
export function updateImpCommitted(
  db: ImpDatabase,
  id: string,
  committedAt: number,
  options: Readonly<{
    isWarm?: boolean;
    prepare: (trx: ImpTransaction, imp: ImpRecord) => Promise<boolean>;
    complete: (trx: ImpTransaction, imp: ImpRecord) => Promise<void>;
  }>,
): Promise<ImpRecord> {
  return withImpTransaction(db, async (trx, at) => {
    const staged = await readImpById(trx, id);

    invariant(staged, 'The imp to commit is missing.');

    if (!(await options.prepare(trx, staged))) {
      return staged;
    }

    const isWarm = options.isWarm === true;

    const updated = await writeImpFact(trx, {
      id,
      at,
      fact: { kind: 'received', isWarm, committedAt },
    });

    invariant(updated);

    await options.complete(trx, updated);

    const released = await readImpById(trx, id);

    invariant(released);

    return released;
  });
}
