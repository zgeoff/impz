import { pick } from '@zgeoff/std';
import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { openTableCore } from '../../core/tables/open-table-core';
import { openBrokerTables } from '../../features/credential-broker/audit/open-broker-tables';
import { PART_COLUMNS } from '../../impd/generated-parts/part-columns';

// the broker's own tables and the core's calls about imps, on a database that a test opened or that
// a test impd runs on
export async function createTestBrokerCore(db: LoggedDatabase) {
  const core = await openTableCore(db, {
    columns: pick(PART_COLUMNS, ['broker_audit', 'broker_trust']),
    existing: [],
    reservedLabels: [],
    activity: { isBusy: () => false, uses: () => ({}) },
  });

  return { storage: openBrokerTables(core), imps: core.imps };
}
