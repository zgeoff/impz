import invariant from 'tiny-invariant';
import { readImpById } from '../../core/rows/list-imps';
import { withImpTransaction } from '../../core/rows/with-imp-transaction';
import type { FoundImpFact, ImpFact, ObservedImpFact } from '../../core/state/types';
import { writeImpFact } from '../../core/state/write-imp-fact';
import type { ImpDatabase } from '../../platform/db/open-database';

export function seedImpFact(
  db: ImpDatabase,
  id: string,
  fact: FoundImpFact | ObservedImpFact | Extract<ImpFact, { kind: 'sleeping' }>,
) {
  return withImpTransaction(db, async (trx, at) => {
    const expected = await readImpById(trx, id);

    invariant(expected);

    const supplied = { ...fact, expected };

    const updated = await writeImpFact(trx, { id, at, fact: supplied });

    invariant(updated);

    return updated;
  });
}
