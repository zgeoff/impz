import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { openTestBrokerTables } from './open-test-broker-tables';

export async function listInstalledCertificates(db: LoggedDatabase) {
  const storage = await openTestBrokerTables(db);

  return storage.tables.select().from('broker_trust').list();
}
