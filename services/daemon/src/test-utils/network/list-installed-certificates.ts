import type { ImpDatabase } from '../../platform/db/open-database';
import { openTestBrokerTables } from './open-test-broker-tables';

// the certificate that the broker last put in a guest of each imp
export async function listInstalledCertificates(db: ImpDatabase) {
  const storage = await openTestBrokerTables(db);

  return storage.tables.select().from('broker_trust').list();
}
