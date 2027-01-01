import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { createTestBrokerCore } from './create-test-broker-core';

// for a test that needs none of the core's calls about imps
export async function openTestBrokerTables(db: LoggedDatabase) {
  const core = await createTestBrokerCore(db);

  return core.storage;
}
