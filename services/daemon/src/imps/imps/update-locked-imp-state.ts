import invariant from 'tiny-invariant';
import { commitHeldRecord } from '../../core/turns/commit-held-record';
import { isHeldRecord } from '../../core/turns/is-held-record';
import type { HeldRecord } from '../../core/turns/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { writeImpStateChange } from '../../platform/db/update-imp-state';
import type { ImpStateChange } from '../../platform/db/update-imp-state';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';

export function updateLockedImpState(
  db: ImpDatabase,
  imp: HeldRecord,
  change: Readonly<ImpStateChange>,
): Promise<HeldRecord> {
  return commitHeldRecord(imp, (finish) =>
    withImpTransaction(db, async (trx, at) => {
      requireTurn(imp);

      const updated = await writeImpStateChange(trx, { id: imp.id, at, change });

      if (updated === null) {
        throw buildNotFoundError('imp', imp.id);
      }

      return finish(updated);
    }),
  );
}

function requireTurn(imp: ImpRecord): void {
  invariant(isHeldRecord(imp), `imp ${imp.id}: a state write needs the imp's lock`);
}
