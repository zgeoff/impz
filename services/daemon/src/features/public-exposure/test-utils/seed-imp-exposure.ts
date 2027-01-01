import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { createClaims } from '../../../core/claims/create-claims';
import type { LoggedDatabase } from '../../../core/events/open-imp-database';
import { isRefused } from '../../../core/tables/refused';
import type { ImpID } from '../../../core/tables/types';
import { createImpWriter } from '../../../core/write-imp/create-imp-writer';
import type { Exposure } from '../types';
import { createTestExposureStore } from './create-test-exposure-store';

// Writes the exposure that an expose stores, or takes it away, with no DNS record and no listener.
export async function seedImpExposure(
  db: LoggedDatabase,
  id: string,
  exposure: Exposure | null,
): Promise<void> {
  const exposures = await createTestExposureStore(db);

  const transactions = exposures.transactions;
  const activity = { isBusy: () => false, uses: () => ({}) };
  const writer = createImpWriter(transactions, activity, new Set(), createClaims());

  const written = await transactions.transact(async (trx) => {
    const imp = await writer.writeImp(trx, { id: toTagged<ImpID>(id), by: 'impd' }, {});

    if (isRefused(imp)) {
      return imp;
    }

    await exposures.store.writeExposure(trx, imp, exposure);

    return null;
  });

  invariant(!isRefused(written), 'the imp takes a change');
}
