import type { ImpDatabase } from '../../platform/db/open-database';
import { openTestBrokerTables } from './open-test-broker-tables';

export async function listInstalledCertificates(db: ImpDatabase) {
  const storage = await openTestBrokerTables(db);

  return storage.tables.select().from('broker_trust').list();
}
