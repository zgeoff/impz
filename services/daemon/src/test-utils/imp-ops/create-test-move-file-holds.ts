import { createFiles } from '../../core/files/create-files';
import { createOpenHolds } from '../../core/files/create-open-holds';
import { createTransactions } from '../../core/tables/create-transactions';
import { createMoveFileHolds } from '../../impd/create-move-file-holds';
import type { ImpDatabase } from '../../platform/db/open-database';

export function createTestMoveFileHolds(db: ImpDatabase) {
  const transactions = createTransactions(db);

  return createMoveFileHolds(db, {
    openHolds: createOpenHolds(),
    files: createFiles(transactions),
    transact: transactions.transact,
  });
}
