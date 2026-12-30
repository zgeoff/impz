import { createClaims } from '../../core/claims/create-claims';
import { createEvents } from '../../core/events/create-events';
import { createTransactions } from '../../core/tables/create-transactions';
import { createImpWriter } from '../../core/write-imp/create-imp-writer';
import { createMoveClaims } from '../../impd/create-move-claims';
import type { ImpDatabase } from '../../platform/db/open-database';

export function createTestMoveClaims(db: ImpDatabase) {
  const transactions = createTransactions(db);
  const claims = createClaims();
  const activity = { isBusy: () => false, uses: () => ({}) };
  const events = createEvents(transactions, activity);

  return createMoveClaims({
    openClaims: claims.openClaims,
    transact: transactions.transact,
    readLegacyQueries: transactions.read,
    imps: createImpWriter(transactions, activity, new Set(), {
      requireToken: claims.requireToken,
      record: events.record,
    }),
  });
}
