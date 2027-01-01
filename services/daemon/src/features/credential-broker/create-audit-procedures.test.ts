import { expect, onTestFinished, test } from 'bun:test';
import type { AccessGrant } from '@impz/api';
import { createImpClient } from '@impz/client';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { openTestBrokerTables } from '../../test-utils/features/open-test-broker-tables';
import { buildMockNewAuditEntry } from '../../test-utils/platform/build-mock-new-audit-entry';
import { removeImp } from '../../test-utils/platform/remove-imp';
import { seedBrokerAuditRows } from '../../test-utils/platform/seed-broker-audit-rows';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { buildMockPrincipal } from '../../test-utils/services/build-mock-principal';
import { createToken } from '../../test-utils/services/create-token';
import { writeAuditEntry } from './audit/write-audit-entry';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const createReader = async (grants: AccessGrant[]) => {
    const token = await createToken(
      harness.impd.tokens,
      { name: 'audit-reader', grants },
      buildMockPrincipal(),
    );

    return createImpClient({
      url: 'http://impd.test',
      token: token.secret,
      fetch: (request) => harness.impd.api.app.handle(request),
    });
  };

  return {
    createImps: async () => {
      const plain = await seedProjectImp(harness, { name: 'web' });
      const shop = await seedProjectImp(harness, { name: 'web', project: 'acme' });

      return { plain, shop };
    },
    createOther: () => seedProjectImp(harness, { name: 'prod' }),
    createReader,
    listAudit: async (grants: AccessGrant[]) => {
      const reader = await createReader(grants);

      return reader.audit.list({});
    },
    client: harness.client,
    db: harness.db,
    storage: await openTestBrokerTables(harness.db),
  };
}

test('#audit.list lists only the sent requests', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.plain.id, impName: 'web', path: '/sent' }),
    null,
  );

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.plain.id, impName: 'web', reason: 'egress-policy' }),
    null,
  );

  const sent = await ctx.client.audit.list({ name: 'web' });

  expect(sent.map((entry) => entry.path)).toStrictEqual(['/sent']);
});

test('#audit.refused lists only the refused requests', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.plain.id, impName: 'web' }),
    null,
  );

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({
      impId: imps.plain.id,
      impName: 'web',
      secretName: null,
      method: 'CONNECT',
      host: 'exfil.test',
      path: null,
      status: 403,
      durationMs: 2,
      reason: 'egress-policy',
    }),
    null,
  );

  const refused: unknown = await ctx.client.audit.refused({ name: 'web' });

  expect(refused).toStrictEqual([
    {
      at: expect.toBeValidDate(),
      imp: 'web',
      method: 'CONNECT',
      host: 'exfil.test',
      path: null,
      status: 403,
      durationMs: 2,
      reason: 'egress-policy',
      detail: null,
    },
  ]);
});

test('#audit.refused names an imp in a project with its project', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({
      impId: imps.shop.id,
      impName: 'web',
      secretName: null,
      method: 'CONNECT',
      host: 'exfil.test',
      path: null,
      status: 403,
      durationMs: 2,
      reason: 'egress-policy',
    }),
    { project: 'acme', owner: null, labels: {} },
  );

  const refused: unknown = await ctx.client.audit.refused({});

  expect(refused).toStrictEqual([
    {
      at: expect.toBeValidDate(),
      imp: 'acme/web',
      method: 'CONNECT',
      host: 'exfil.test',
      path: null,
      status: 403,
      durationMs: 2,
      reason: 'egress-policy',
      detail: null,
    },
  ]);
});

test('#audit.list answers the newest 100 rows when the caller gives no limit', async () => {
  const ctx = await setupTest();

  await seedBrokerAuditRows(ctx.db, { impID: 'gone', count: 101, reason: null });

  const rows = await ctx.client.audit.list({});

  expect(rows.map((row) => row.path)).toStrictEqual(
    Array.from({ length: 100 }, (_, index) => `/${String(101 - index)}`),
  );
});

test('#audit.list refuses a limit over 1000 rows', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.audit.list({ limit: 1001 })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test('#audit.list refuses a name that no imp holds', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.audit.list({ name: 'nobody' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('#audit.list keeps the rows of a destroyed imp under its name', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.plain.id, impName: 'web', path: '/kept' }),
    null,
  );

  await ctx.client.imps.remove({ name: 'web' });

  const left = await ctx.client.audit.list({});

  expect(left.map((row) => [row.imp, row.path])).toStrictEqual([['web', '/kept']]);
});

test('#audit.refused lists a token limited to some names only the refused requests of those imps', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();
  const other = await ctx.createOther();

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.plain.id, impName: 'web', reason: 'egress-policy' }),
    null,
  );

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: other.id, impName: 'prod', reason: 'egress-policy' }),
    null,
  );

  const reader = await ctx.createReader([{ scope: 'read', on: { names: ['web'] } }]);
  const seen = await reader.audit.refused({});

  expect(seen.map((entry) => entry.imp)).toStrictEqual(['web']);
});

test('#audit.list shows the broker entries of a project imp to a grant naming that project only', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.plain.id, impName: 'web', path: '/plain' }),
    null,
  );

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.shop.id, impName: 'web', path: '/shop' }),
    { project: 'acme', owner: null, labels: {} },
  );

  const rows = await ctx.listAudit([{ scope: 'read', on: { projects: ['acme'] } }]);

  expect(rows).toStrictEqual([
    {
      at: expect.any(Date),
      imp: 'acme/web',
      secret: expect.any(String),
      method: 'GET',
      host: expect.any(String),
      path: '/shop',
      status: 200,
      requestBytes: expect.any(Number),
      responseBytes: expect.any(Number),
      durationMs: expect.any(Number),
    },
  ]);
});

test('#audit.list shows only the broker entries of a plain imp to a names grant matching its name', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.plain.id, impName: 'web', path: '/plain' }),
    null,
  );

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.shop.id, impName: 'web', path: '/shop' }),
    { project: 'acme', owner: null, labels: {} },
  );

  const rows = await ctx.listAudit([{ scope: 'read', on: { names: ['web'] } }]);

  expect(rows).toStrictEqual([
    {
      at: expect.any(Date),
      imp: 'web',
      secret: expect.any(String),
      method: 'GET',
      host: expect.any(String),
      path: '/plain',
      status: 200,
      requestBytes: expect.any(Number),
      responseBytes: expect.any(Number),
      durationMs: expect.any(Number),
    },
  ]);
});

test('#audit.list keeps showing the broker entries of a destroyed project imp to a grant naming that project only', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.shop.id, impName: 'web', path: '/shop' }),
    { project: 'acme', owner: null, labels: {} },
  );

  await removeImp(ctx.db, imps.shop.id);

  const rows = await ctx.listAudit([{ scope: 'read', on: { projects: ['acme'] } }]);

  expect(rows).toStrictEqual([
    {
      at: expect.any(Date),
      imp: 'acme/web',
      secret: expect.any(String),
      method: 'GET',
      host: expect.any(String),
      path: '/shop',
      status: 200,
      requestBytes: expect.any(Number),
      responseBytes: expect.any(Number),
      durationMs: expect.any(Number),
    },
  ]);
});

test('#audit.list keeps showing the broker entries of a destroyed plain imp to a names grant matching its name', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.plain.id, impName: 'web', path: '/plain' }),
    null,
  );

  await removeImp(ctx.db, imps.plain.id);

  const rows = await ctx.listAudit([{ scope: 'read', on: { names: ['web'] } }]);

  expect(rows).toStrictEqual([
    {
      at: expect.any(Date),
      imp: 'web',
      secret: expect.any(String),
      method: 'GET',
      host: expect.any(String),
      path: '/plain',
      status: 200,
      requestBytes: expect.any(Number),
      responseBytes: expect.any(Number),
      durationMs: expect.any(Number),
    },
  ]);
});

test('#audit.list hides the broker entries of a destroyed project imp from a names grant matching its name', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.shop.id, impName: 'web', path: '/shop' }),
    { project: 'acme', owner: null, labels: {} },
  );

  await removeImp(ctx.db, imps.shop.id);

  const rows = await ctx.listAudit([{ scope: 'read', on: { names: ['web'] } }]);

  expect(rows).toStrictEqual([]);
});

test('#audit.list keeps showing the broker entries of a destroyed imp to a grant on its labels', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.plain.id, impName: 'web', path: '/plain' }),
    { project: null, owner: null, labels: { tier: 'db' } },
  );

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.shop.id, impName: 'web', path: '/shop' }),
    { project: 'acme', owner: null, labels: { tier: 'web', team: 'a' } },
  );

  await removeImp(ctx.db, imps.plain.id);
  await removeImp(ctx.db, imps.shop.id);

  const rows = await ctx.listAudit([{ scope: 'read', on: { labels: { tier: 'web' } } }]);

  expect(rows.map((row) => row.path)).toStrictEqual(['/shop']);
});

test('#audit.list keeps showing the broker entries of a destroyed imp to a grant on its owner', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.plain.id, impName: 'web', path: '/plain' }),
    { project: null, owner: { iss: 'host:h1', sub: 'token:t2' }, labels: {} },
  );

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.shop.id, impName: 'web', path: '/shop' }),
    { project: 'acme', owner: { iss: 'host:h1', sub: 'token:t1' }, labels: {} },
  );

  await removeImp(ctx.db, imps.plain.id);
  await removeImp(ctx.db, imps.shop.id);

  const rows = await ctx.listAudit([
    { scope: 'read', on: { owners: [{ iss: 'host:h1', sub: 'token:t1' }] } },
  ]);

  expect(rows.map((row) => row.path)).toStrictEqual(['/shop']);
});

test('#audit.list judges a live imp by the labels it has now, whatever its broker entries recorded', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.shop.id, impName: 'web', path: '/shop' }),
    { project: 'acme', owner: null, labels: { tier: 'web' } },
  );

  const rows = await ctx.listAudit([{ scope: 'read', on: { labels: { tier: 'web' } } }]);

  expect(rows).toStrictEqual([]);
});

test('#audit.list hides a destroyed imp’s broker entry that recorded no labels from a grant on labels', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.plain.id, impName: 'web', path: '/plain' }),
    null,
  );

  await removeImp(ctx.db, imps.plain.id);

  const rows = await ctx.listAudit([{ scope: 'read', on: { labels: { tier: 'web' } } }]);

  expect(rows).toStrictEqual([]);
});

test('#audit.list shows a broker entry written after the imp was destroyed to a grant naming its project only', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await removeImp(ctx.db, imps.shop.id);

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.shop.id, impName: 'web', path: '/late' }),
    { project: 'acme', owner: null, labels: {} },
  );

  const rows = await ctx.listAudit([{ scope: 'read', on: { projects: ['acme'] } }]);

  expect(rows).toStrictEqual([
    {
      at: expect.any(Date),
      imp: 'acme/web',
      secret: expect.any(String),
      method: 'GET',
      host: expect.any(String),
      path: '/late',
      status: 200,
      requestBytes: expect.any(Number),
      responseBytes: expect.any(Number),
      durationMs: expect.any(Number),
    },
  ]);
});

test('#audit.list hides a broker entry written after the imp was destroyed from a names grant matching its name', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await removeImp(ctx.db, imps.shop.id);

  await writeAuditEntry(
    ctx.storage,
    buildMockNewAuditEntry({ impId: imps.shop.id, impName: 'web', path: '/late' }),
    { project: 'acme', owner: null, labels: {} },
  );

  const rows = await ctx.listAudit([{ scope: 'read', on: { names: ['web'] } }]);

  expect(rows).toStrictEqual([]);
});
