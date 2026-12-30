import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { writeImpFact } from './write-imp-fact';

// The imp's claim ends in the transaction that makes the imp runnable here, so no restart finds one
// without the other.
export function updateImpCommitted(
  db: ImpDatabase,
  id: string,
  committedAt: number,
  options: Readonly<{
    isWarm?: boolean;
    endClaim: (trx: ImpTransaction, imp: ImpRecord) => Promise<void>;
  }>,
): Promise<ImpRecord> {
  return withImpTransaction(db, async (trx, at) => {
    const isWarm = options.isWarm === true;

    const updated = await writeImpFact(trx, {
      id,
      at,
      fact: { kind: 'received', isWarm, committedAt },
    });

    invariant(updated);

    await options.endClaim(trx, updated);

    const released = await readImpById(trx, id);

    invariant(released);

    return released;
  });
}
