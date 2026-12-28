import invariant from 'tiny-invariant';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { withImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { FaultWatch } from '../../state/types';
import { writeReboot } from '../../state/write-imp-fact';
import { commitHeldRecord } from '../../turns/commit-held-record';
import { isHeldRecord } from '../../turns/is-held-record';
import type { HeldRecord } from '../../turns/types';

export function checkReboot(
  db: ImpDatabase,
  held: HeldRecord,
  watch: FaultWatch,
): Promise<HeldRecord> {
  return commitHeldRecord(held, (finish) =>
    withImpTransaction(db, async (trx, at) => {
      invariant(isHeldRecord(held), `imp ${held.id}: a state write needs the imp's lock`);

      const updated = await writeReboot(trx, held.id, at, watch);

      return finish(updated);
    }),
  );
}
