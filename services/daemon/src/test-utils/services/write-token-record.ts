import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { openStandaloneAccessTables } from '../../impd/open-standalone-access-tables';
import { writeTokenRecord as writeStoredToken } from '../../services/access/storage/list-token-records';
import type {
  TokenRecord,
  TokenSshKeyRecord,
} from '../../services/access/storage/list-token-records';
import { requireAnswer } from '../core/require-answer';

export async function writeTokenRecord(
  db: LoggedDatabase,
  token: Readonly<TokenRecord>,
  keys: readonly TokenSshKeyRecord[],
): Promise<void> {
  const storage = await openStandaloneAccessTables(db);
  const refused = await writeStoredToken(storage, token, keys);

  requireAnswer(refused);
}
