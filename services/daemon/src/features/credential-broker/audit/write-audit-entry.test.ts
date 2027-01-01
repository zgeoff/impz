import { expect, test } from 'bun:test';
import { peek } from 'bun';
import { openTestBrokerTables } from '../../../test-utils/features/open-test-broker-tables';
import { buildMockNewAuditEntry } from '../../../test-utils/platform/build-mock-new-audit-entry';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { seedBrokerAuditRows } from '../../../test-utils/platform/seed-broker-audit-rows';
import { listAuditEntries } from './list-audit-entries';
import { listRefusedRequests } from './list-refused-requests';
import { AUDIT_ROWS, AUDIT_ROWS_PER_IMP, writeAuditEntry } from './write-audit-entry';

async function setupTest() {
  const database = await createTestDatabase();

  return { db: database.db, storage: await openTestBrokerTables(database.db) };
}

test('it keeps the newest sent rows of each imp', async () => {
  const ctx = await setupTest();

  await seedBrokerAuditRows(ctx.db, { impID: 'imp-1', count: AUDIT_ROWS_PER_IMP, reason: null });

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: 'imp-1', path: '/newest' }),
    null,
  );

  const rows = await listAuditEntries(ctx.storage, {
    impID: 'imp-1',
    limit: 2000,
    isVisible: null,
  });

  expect(rows).toHaveLength(AUDIT_ROWS_PER_IMP);
  expect([rows[0]?.path, rows.at(-1)?.path]).toStrictEqual(['/newest', '/2']);
});

test('it keeps the newest refused rows of each imp', async () => {
  const ctx = await setupTest();

  await seedBrokerAuditRows(ctx.db, {
    impID: 'imp-1',
    count: AUDIT_ROWS_PER_IMP,
    reason: 'egress-policy',
  });

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: 'imp-1', host: 'newest.test', reason: 'egress-policy' }),
    null,
  );

  const rows = await listRefusedRequests(ctx.storage, {
    impID: 'imp-1',
    limit: 2000,
    isVisible: null,
  });

  expect(rows).toHaveLength(AUDIT_ROWS_PER_IMP);
  expect([rows[0]?.host, rows.at(-1)?.host]).toStrictEqual(['newest.test', 'h2.test']);
});

test('it keeps the sent rows of an imp whose refused rows pass the cap, and the rows of other imps', async () => {
  const ctx = await setupTest();

  await seedBrokerAuditRows(ctx.db, { impID: 'imp-1', count: 1, reason: null });
  await seedBrokerAuditRows(ctx.db, { impID: 'imp-2', count: 1, firstID: 2, reason: null });

  await seedBrokerAuditRows(ctx.db, {
    impID: 'imp-1',
    count: AUDIT_ROWS_PER_IMP,
    firstID: 3,
    reason: 'egress-policy',
  });

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: 'imp-1', reason: 'egress-policy' }),
    null,
  );

  const rows = await listAuditEntries(ctx.storage, { impID: null, limit: 10, isVisible: null });

  expect(rows.map((row) => row.path)).toStrictEqual(['/2', '/1']);
});

test('it removes the rows that a lowered cap leaves past it', async () => {
  const ctx = await setupTest();

  await seedBrokerAuditRows(ctx.db, {
    impID: 'imp-1',
    count: AUDIT_ROWS_PER_IMP + 3,
    reason: null,
  });

  await writeAuditEntry(ctx.storage, buildMockNewAuditEntry({ impId: 'imp-1' }), null);

  const rows = await listAuditEntries(ctx.storage, {
    impID: 'imp-1',
    limit: 2000,
    isVisible: null,
  });

  expect(rows).toHaveLength(AUDIT_ROWS_PER_IMP);
  expect(rows.at(-1)?.path).toBe('/5');
});

test('it keeps every row while the table is under its cap, however far apart their ids', async () => {
  const ctx = await setupTest();

  await seedBrokerAuditRows(ctx.db, { impID: 'imp-1', count: 1, reason: null });

  await seedBrokerAuditRows(ctx.db, {
    impID: 'imp-2',
    count: 1,
    firstID: AUDIT_ROWS,
    reason: null,
  });

  await writeAuditEntry(ctx.storage, buildMockNewAuditEntry({ path: '/newest' }), null);

  const rows = await listAuditEntries(ctx.storage, { impID: null, limit: 10, isVisible: null });

  expect(rows.map((row) => row.path)).toStrictEqual(['/newest', `/${String(AUDIT_ROWS)}`, '/1']);
});

test('it wakes no reader of the event log, even when it removes an old row', async () => {
  const ctx = await setupTest();

  await seedBrokerAuditRows(ctx.db, { impID: 'imp-1', count: AUDIT_ROWS_PER_IMP, reason: null });

  const change = ctx.db.log.changes.next(new AbortController().signal);

  await writeAuditEntry(ctx.storage, buildMockNewAuditEntry({ impId: 'imp-1' }), null);

  expect(peek.status(change)).toBe('pending');
});

test('it removes the oldest rows across every imp past the table cap', async () => {
  const ctx = await setupTest();

  await seedBrokerAuditRows(ctx.db, { impID: 'gone', count: AUDIT_ROWS, reason: null });
  await writeAuditEntry(ctx.storage, buildMockNewAuditEntry(), null);

  const kept = await runSql(ctx.db, 'SELECT COUNT(*) AS rows, MIN(id) AS oldest FROM broker_audit');

  expect(kept).toStrictEqual([{ rows: AUDIT_ROWS, oldest: 2 }]);
});
