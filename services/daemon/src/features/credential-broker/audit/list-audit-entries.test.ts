import { expect, test } from 'bun:test';
import { openTestBrokerTables } from '../../../test-utils/network/open-test-broker-tables';
import { buildMockNewAuditEntry } from '../../../test-utils/platform/build-mock-new-audit-entry';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { listAuditEntries, listRefusedRequests } from './list-audit-entries';
import { writeAuditEntry } from './write-audit-entry';

async function setupTest() {
  const database = await createTestDatabase();

  return { storage: await openTestBrokerTables(database.db) };
}

test('#listAuditEntries lists the rows of one imp newest first, up to the limit', async () => {
  const ctx = await setupTest();

  for (const path of ['/a', '/b', '/c']) {
    await writeAuditEntry(ctx.storage, buildMockNewAuditEntry({ impId: 'imp-1', path }), null);
  }

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: 'imp-2', path: '/other' }),
    null,
  );

  const rows = await listAuditEntries(ctx.storage, { impID: 'imp-1', limit: 2, isVisible: null });

  expect(rows.map((row) => row.path)).toStrictEqual(['/c', '/b']);
});

test('#listAuditEntries lists only the rows that the filter accepts', async () => {
  const ctx = await setupTest();

  await writeAuditEntry(ctx.storage, buildMockNewAuditEntry({ impName: 'dev' }), null);
  await writeAuditEntry(ctx.storage, buildMockNewAuditEntry({ impName: 'other' }), null);

  const rows = await listAuditEntries(ctx.storage, {
    impID: null,
    limit: 10,
    isVisible: (imp) => imp.name === 'dev',
  });

  expect(rows.map((row) => row.imp)).toStrictEqual(['dev']);
});

test('#listAuditEntries hands the filter the imp as the row recorded it', async () => {
  const ctx = await setupTest();

  await writeAuditEntry(ctx.storage, buildMockNewAuditEntry({ impId: 'imp-1', impName: 'dev' }), {
    project: 'garden',
    owner: { iss: 'host:h1', sub: 'token:t1' },
    labels: { tier: 'web' },
  });

  const seen: unknown[] = [];

  await listAuditEntries(ctx.storage, {
    impID: null,
    limit: 10,
    isVisible: (imp) => {
      seen.push({ ...imp });

      return true;
    },
  });

  expect(seen).toStrictEqual([
    {
      id: 'imp-1',
      name: 'dev',
      project: 'garden',
      owner: { iss: 'host:h1', sub: 'token:t1' },
      labels: { tier: 'web' },
    },
  ]);
});

test('#listRefusedRequests lists only the refused rows, and #listAuditEntries only the sent ones', async () => {
  const ctx = await setupTest();

  const at = new Date(Date.UTC(2026, 0, 1));

  await writeAuditEntry(ctx.storage, buildMockNewAuditEntry({ path: '/sent' }), null);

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

  const query = { impID: null, limit: 10, isVisible: null };

  const sent = await listAuditEntries(ctx.storage, query);
  const refused = await listRefusedRequests(ctx.storage, query);

  expect(sent.map((row) => row.path)).toStrictEqual(['/sent']);

  expect(refused).toStrictEqual([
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
