import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { createGrantCopies } from '../../impd/create-grant-copies';
import { createTestSecretCore } from './create-test-secret-core';

// What a move, a backup and a fork ask about grants, for a test that boots no impd.
export async function createTestGrantCopies(db: LoggedDatabase) {
  const core = await createTestSecretCore(db);

  return createGrantCopies(core, core.grants);
}
