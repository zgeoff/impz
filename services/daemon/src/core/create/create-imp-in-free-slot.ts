import { writeImpRow } from '../../platform/db/list-imps';
import type { ImpRecord, NewImp } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { allocateSlot } from './allocate-slot';

interface FreeSlots {
  readonly count: number;

  // runs in the transaction that inserts the row, so the holds on the imp's artifacts commit with it
  readonly onInserted?: (trx: ImpTransaction, imp: ImpRecord) => Promise<void>;
  readonly findIp: (slot: number) => string;

  // the check of the caller's credential, which the transaction runs before anything else
  readonly check?: ((trx: ImpTransaction) => Promise<unknown>) | undefined;
}

export function createImpInFreeSlot(
  db: ImpDatabase,
  imp: Omit<NewImp, 'slot' | 'ip'>,
  slots: FreeSlots,
): Promise<ImpRecord> {
  return withImpTransaction(db, async (trx, at) => {
    await slots.check?.(trx);

    const slot = await allocateSlot(trx, slots.count);

    return writeImpRow(trx, { ...imp, slot, ip: slots.findIp(slot) }, at, slots.onInserted);
  });
}
