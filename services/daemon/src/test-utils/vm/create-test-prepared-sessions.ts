import { pick } from '@zgeoff/std';
import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { openTableCore } from '../../core/tables/open-table-core';
import { PART_COLUMNS } from '../../impd/generated-parts/part-columns';
import { createPreparedSessions } from '../../services/programs/create-prepared-sessions';

export async function createTestPreparedSessions(db: LoggedDatabase) {
  const core = await openTableCore(db, {
    columns: pick(PART_COLUMNS, ['prepared_sessions']),
    existing: [],
    reservedLabels: [],
    activity: { isBusy: () => false, uses: () => ({}) },
  });

  return createPreparedSessions({ ...core, now: db.log.now });
}
