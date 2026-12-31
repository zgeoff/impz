import { pick } from '@zgeoff/std';
import { openTableCore } from '../../core/tables/open-table-core';
import { openBrokerTables } from '../../features/credential-broker/audit/open-broker-tables';
import { PART_COLUMNS } from '../../impd/generated-parts/part-columns';
import type { ImpDatabase } from '../../platform/db/open-database';

// the broker's own tables and the core's calls about imps, on a database that a test opened or that
// a test impd runs on
export async function createTestBrokerCore(db: ImpDatabase) {
  const core = await openTableCore(db, {
    requireLiveCredential: () => Promise.reject(new Error('the broker acts for no caller')),
    columns: pick(PART_COLUMNS, ['broker_audit', 'broker_trust']),
    existing: [],
    reservedLabels: [],
    activity: { isBusy: () => false, uses: () => ({}) },
  });

  return { storage: openBrokerTables(core), imps: core.imps };
}
