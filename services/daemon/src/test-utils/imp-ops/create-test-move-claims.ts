import { createClaims } from '../../core/claims/create-claims';
import { createEvents } from '../../core/events/create-events';
import { createImpWriter } from '../../core/write-imp/create-imp-writer';
import { createTestExposureStore } from '../../features/public-exposure/test-utils/create-test-exposure-store';
import { createMoveClaims } from '../../impd/create-move-claims';
import type { ImpDatabase } from '../../platform/db/open-database';

export async function createTestMoveClaims(db: ImpDatabase) {
  const exposures = await createTestExposureStore(db);

  const transactions = exposures.transactions;
  const claims = createClaims();
  const activity = { isBusy: () => false, uses: () => ({}) };
  const events = createEvents(transactions, activity);

  return createMoveClaims({
    openClaims: claims.openClaims,
    transact: transactions.transact,
    readLegacyQueries: transactions.read,
    mayMove: exposures.store.mayMove,
    imps: createImpWriter(transactions, activity, new Set(), {
      requireToken: claims.requireToken,
      record: events.record,
    }),
  });
}
