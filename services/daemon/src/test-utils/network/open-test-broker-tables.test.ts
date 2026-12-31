import { expect, test } from 'bun:test';
import { createTestDatabase } from '../platform/create-test-database';
import { seedBrokerAuditRows } from '../platform/seed-broker-audit-rows';
import { openTestBrokerTables } from './open-test-broker-tables';

test('it reads the audit rows of the database it is given', async () => {
  const ctx = await createTestDatabase();

  await seedBrokerAuditRows(ctx.db, { impID: 'imp-1', count: 1, reason: null });

  const storage = await openTestBrokerTables(ctx.db);
  const rows = await storage.tables.select().from('broker_audit').list();

  expect(rows.map((row) => row.path)).toStrictEqual(['/1']);
});
