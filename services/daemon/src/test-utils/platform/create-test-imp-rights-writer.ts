import { createClaims } from '../../core/claims/create-claims';
import { createTransactions } from '../../core/tables/create-transactions';
import { createImpRightsWriter } from '../../core/write-imp/create-imp-rights-writer';
import { createImpWriter } from '../../core/write-imp/create-imp-writer';
import type { ImpDatabase } from '../../platform/db/open-database';
import { requireLiveCredential } from '../../services/access/auth/require-live-credential';

export function createTestImpRightsWriter(db: ImpDatabase) {
  const transactions = createTransactions(db);
  const activity = { isBusy: () => false, uses: () => ({}) };

  const writer = createImpWriter(transactions, activity, new Set(), {
    record: () => Promise.resolve(),
    requireToken: createClaims().requireToken,
  });

  return createImpRightsWriter(transactions, writer, requireLiveCredential);
}
