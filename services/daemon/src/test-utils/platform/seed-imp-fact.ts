import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type { ImpFact, ObservedImpFact } from '../../core/state/types';
import { writeImpFact } from '../../core/state/write-imp-fact';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';

export function seedImpFact(
  db: ImpDatabase,
  id: string,
  fact:
    | ObservedImpFact
    | { readonly kind: 'sleeping'; readonly sleptAt?: Date }
    | { readonly kind: 'running'; readonly vmID: string },
) {
  return withImpTransaction(db, async (trx, at) => {
    const expected = await readImpById(trx, id);

    invariant(expected);

    const supplied = match(fact)
      .returnType<ImpFact>()
      .with({ kind: 'sleeping' }, (sleep) => ({
        kind: 'sleeping',
        vmID: expected.vmId,
        detail: {},
        sleptAt: sleep.sleptAt ?? new Date(at),
      }))
      .with({ kind: 'running' }, (wake) => ({ ...wake, detail: {}, firecrackerVersion: 'v1.17.0' }))
      .otherwise((observed) => ({ ...observed, expected }));

    const updated = await writeImpFact(trx, { id, at, fact: supplied });

    invariant(updated);

    return updated;
  });
}
