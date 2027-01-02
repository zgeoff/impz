import type { ImpDatabase, ImpTransaction } from '../../platform/db/open-database';
import { writeImpRow } from '../rows/list-imps';
import type { ImpRecord, NewImp } from '../rows/list-imps';
import { withRefusableTransaction } from '../rows/with-refusable-transaction';
import { isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import { allocateSlot } from './allocate-slot';

interface FreeSlots {
  readonly count: number;

  // runs in the transaction that inserts the row, so the holds on the imp's artifacts commit with it
  readonly onInserted?: (trx: ImpTransaction, imp: ImpRecord) => Promise<Refused | null>;
  readonly findIp: (slot: number) => string;

  // the check of the caller's credential, which the transaction runs before anything else
  readonly check?: ((trx: ImpTransaction) => Promise<Refused | null>) | undefined;
}

// A refusal leaves no row behind.
export function createImpInFreeSlot(
  db: ImpDatabase,
  imp: Omit<NewImp, 'slot' | 'ip'>,
  slots: FreeSlots,
): Promise<ImpRecord | Refused> {
  return withRefusableTransaction(db, async (trx, at) => {
    const refused = await slots.check?.(trx);

    if (isRefused(refused)) {
      return refused;
    }

    const slot = await allocateSlot(trx, slots.count);

    return writeImpRow(trx, { ...imp, slot, ip: slots.findIp(slot) }, at, slots.onInserted);
  });
}
