import { expect, test } from 'bun:test';
import { createTestDatabase } from './create-test-database';
import { runSql } from './run-sql';
import { seedBrokerAuditRows } from './seed-broker-audit-rows';

test('it writes the requested number of rows, each with its ID in its path and host', async () => {
  const ctx = await createTestDatabase();

  await seedBrokerAuditRows(ctx.db, { impID: 'imp-1', count: 2, firstID: 7, reason: null });

  const rows = await runSql(ctx.db, 'SELECT id, imp_id, path, host, reason FROM broker_audit');

  expect(rows).toStrictEqual([
    { id: 7, imp_id: 'imp-1', path: '/7', host: 'h7.test', reason: null },
    { id: 8, imp_id: 'imp-1', path: '/8', host: 'h8.test', reason: null },
  ]);
});

test('it writes no row for a count of 0', async () => {
  const ctx = await createTestDatabase();

  await seedBrokerAuditRows(ctx.db, { impID: 'imp-1', count: 0, reason: null });

  const rows = await runSql(ctx.db, 'SELECT id FROM broker_audit');

  expect(rows).toStrictEqual([]);
});

test('it writes refused rows from the first ID', async () => {
  const ctx = await createTestDatabase();

  await seedBrokerAuditRows(ctx.db, { impID: 'imp-1', count: 1, reason: 'egress-policy' });

  const rows = await runSql(ctx.db, 'SELECT id, reason FROM broker_audit');

  expect(rows).toStrictEqual([{ id: 1, reason: 'egress-policy' }]);
});
