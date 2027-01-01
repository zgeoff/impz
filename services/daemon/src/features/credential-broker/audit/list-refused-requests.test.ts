import { expect, test } from 'bun:test';
import { openTestBrokerTables } from '../../../test-utils/features/open-test-broker-tables';
import { buildMockNewAuditEntry } from '../../../test-utils/platform/build-mock-new-audit-entry';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { listRefusedRequests } from './list-refused-requests';
import { writeAuditEntry } from './write-audit-entry';

async function setupTest() {
  const database = await createTestDatabase();

  return { storage: await openTestBrokerTables(database.db) };
}

test('it lists a refused request with its reason and detail, and no sent one', async () => {
  const ctx = await setupTest();

  const at = new Date(Date.UTC(2026, 0, 1));

  await writeAuditEntry(ctx.storage, buildMockNewAuditEntry(), null);

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({
      impName: 'dev',
      secretName: null,
      at,
      method: 'CONNECT',
      host: 'exfil.test',
      path: null,
      status: 403,
      durationMs: 2,
      reason: 'egress-policy',
      detail: 'not on the list',
    }),
    null,
  );

  const rows = await listRefusedRequests(ctx.storage, { impID: null, limit: 10, isVisible: null });

  expect(rows).toStrictEqual([
    {
      at,
      imp: 'dev',
      method: 'CONNECT',
      host: 'exfil.test',
      path: null,
      status: 403,
      durationMs: 2,
      reason: 'egress-policy',
      detail: 'not on the list',
    },
  ]);
});
