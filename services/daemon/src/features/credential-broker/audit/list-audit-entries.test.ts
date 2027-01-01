import { expect, test } from 'bun:test';
import { openTestBrokerTables } from '../../../test-utils/features/open-test-broker-tables';
import { buildMockNewAuditEntry } from '../../../test-utils/platform/build-mock-new-audit-entry';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { listAuditEntries } from './list-audit-entries';
import { writeAuditEntry } from './write-audit-entry';

async function setupTest() {
  const database = await createTestDatabase();

  return { storage: await openTestBrokerTables(database.db) };
}

test('it lists a sent request with its sizes and time, and no refused one', async () => {
  const ctx = await setupTest();

  const at = new Date(Date.UTC(2026, 0, 1));

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({
      impName: 'dev',
      secretName: 'gh',
      at,
      method: 'POST',
      host: 'api.test',
      path: '/sent',
      status: 201,
      requestBytes: 3,
      responseBytes: 5,
      durationMs: 7,
    }),
    null,
  );

  await writeAuditEntry(ctx.storage, buildMockNewAuditEntry({ reason: 'egress-policy' }), null);

  const rows = await listAuditEntries(ctx.storage, { impID: null, limit: 10, isVisible: null });

  expect(rows).toStrictEqual([
    {
      at,
      imp: 'dev',
      secret: 'gh',
      method: 'POST',
      host: 'api.test',
      path: '/sent',
      status: 201,
      requestBytes: 3,
      responseBytes: 5,
      durationMs: 7,
    },
  ]);
});

test('it lists the rows of one imp newest first, up to the limit', async () => {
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

test('it lists only the rows that the filter accepts', async () => {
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

test('it hands the filter the imp as the row recorded it', async () => {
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
