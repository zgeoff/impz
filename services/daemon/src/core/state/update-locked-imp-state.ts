import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { commitHeldRecord } from '../turns/commit-held-record';
import { isHeldRecord } from '../turns/is-held-record';
import type { HeldRecord } from '../turns/types';
import type { FoundImpFact, ObservedImpFact, WriteWithFact } from './types';
import { writeImpFact } from './write-imp-fact';

export function updateLockedImpState(
  db: ImpDatabase,
  imp: HeldRecord,
  change: Readonly<FoundImpFact | ObservedImpFact>,
  writeAlso?: WriteWithFact,
): Promise<HeldRecord> {
  return commitHeldRecord(imp, (finish) =>
    withImpTransaction(db, async (trx, at) => {
      requireTurn(imp);

      const updated = await writeImpFact(trx, {
        id: imp.id,
        at,
        fact: { ...change, expected: imp },
      });

      if (updated === null) {
        throw buildNotFoundError('imp', imp.id);
      }

      await writeAlso?.(trx, at);

      return finish(updated);
    }),
  );
}

function requireTurn(imp: ImpRecord): void {
  invariant(isHeldRecord(imp), `imp ${imp.id}: a state write needs the imp's lock`);
}
