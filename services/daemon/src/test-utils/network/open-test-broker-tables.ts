import type { ImpDatabase } from '../../platform/db/open-database';
import { createTestBrokerCore } from './create-test-broker-core';

// for a test that needs none of the core's calls about imps
export async function openTestBrokerTables(db: ImpDatabase) {
  const core = await createTestBrokerCore(db);

  return core.storage;
}
