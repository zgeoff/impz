import { pick } from '@zgeoff/std';
import { openTableCore } from '../../core/tables/open-table-core';
import { PART_COLUMNS } from '../../impd/generated-parts/part-columns';
import type { ImpDatabase } from '../../platform/db/open-database';
import { requireLiveCredential } from '../../services/access/auth/require-live-credential';
import { createPreparedSessions } from '../../services/programs/create-prepared-sessions';

export async function createTestPreparedSessions(db: ImpDatabase) {
  const core = await openTableCore(db, {
    requireLiveCredential,
    columns: pick(PART_COLUMNS, ['prepared_sessions']),
    existing: [],
    reservedLabels: [],
    activity: { isBusy: () => false, uses: () => ({}) },
  });

  return createPreparedSessions({ ...core, now: db.log.now });
}
