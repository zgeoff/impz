import { expect, onTestFinished, test } from 'bun:test';
import type { AccessGrant } from '@impz/api';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { call } from '@orpc/server';
import { removeImp } from '../platform/db/list-imps';
import { writeAuditEntry } from '../platform/db/write-audit-entry';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { createTestAccess } from '../test-utils/identity/create-test-access';
import { buildMockNewAuditEntry } from '../test-utils/platform/build-mock-new-audit-entry';
import { seedProjectImp } from '../test-utils/platform/seed-project-imp';
import { createAuditRoutes } from './create-audit-routes';
import { createImplementer } from './create-implementer';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const access = createTestAccess({
    db: harness.db,
    imps: harness.impd.imps,
    readImp: harness.impd.imps.readImpRecordByRef,
  });

  const os = createImplementer({ access, now: () => Date.now() });
  const routes = createAuditRoutes(os, { access, broker: harness.impd.broker });

  const ctx = {
    createImps: async () => {
      const plain = await seedProjectImp(harness, { name: 'web' });
      const shop = await seedProjectImp(harness, { name: 'web', project: 'acme' });

      return { plain, shop };
    },
    listAudit: (grants: AccessGrant[]) =>
      call(
        routes.list,
        {},
        {
          context: { principal: buildMockPrincipal({ grants }), ends: null },
          path: ['audit', 'list'],
        },
      ),
    db: harness.db,
  };

  return ctx;
}

test('#audit.list shows the broker entries of a project imp to a grant naming that project only', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeAuditEntry(
    ctx.db,
    buildMockNewAuditEntry({ impId: imps.plain.id, impName: 'web', path: '/plain' }),
    null,
  );

  await writeAuditEntry(
    ctx.db,
    buildMockNewAuditEntry({ impId: imps.shop.id, impName: 'web', path: '/shop' }),
    { project: 'acme', owner: null, labels: {} },
  );

  const rows = await ctx.listAudit([{ scope: 'read', on: { projects: ['acme'] } }]);

  expect(rows).toStrictEqual([
    {
      at: expect.any(Date),
      imp: 'web',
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
    ctx.db,
    buildMockNewAuditEntry({ impId: imps.plain.id, impName: 'web', path: '/plain' }),
    null,
  );

  await writeAuditEntry(
    ctx.db,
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
    ctx.db,
    buildMockNewAuditEntry({ impId: imps.shop.id, impName: 'web', path: '/shop' }),
    { project: 'acme', owner: null, labels: {} },
  );

  await removeImp(ctx.db, imps.shop.id);

  const rows = await ctx.listAudit([{ scope: 'read', on: { projects: ['acme'] } }]);

  expect(rows).toStrictEqual([
    {
      at: expect.any(Date),
      imp: 'web',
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
    ctx.db,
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
    ctx.db,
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
    ctx.db,
    buildMockNewAuditEntry({ impId: imps.plain.id, impName: 'web', path: '/plain' }),
    { project: null, owner: null, labels: { tier: 'db' } },
  );

  await writeAuditEntry(
    ctx.db,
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
    ctx.db,
    buildMockNewAuditEntry({ impId: imps.plain.id, impName: 'web', path: '/plain' }),
    { project: null, owner: { iss: 'host:h1', sub: 'token:t2' }, labels: {} },
  );

  await writeAuditEntry(
    ctx.db,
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
    ctx.db,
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
    ctx.db,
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
    ctx.db,
    buildMockNewAuditEntry({ impId: imps.shop.id, impName: 'web', path: '/late' }),
    { project: 'acme', owner: null, labels: {} },
  );

  const rows = await ctx.listAudit([{ scope: 'read', on: { projects: ['acme'] } }]);

  expect(rows).toStrictEqual([
    {
      at: expect.any(Date),
      imp: 'web',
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
    ctx.db,
    buildMockNewAuditEntry({ impId: imps.shop.id, impName: 'web', path: '/late' }),
    { project: 'acme', owner: null, labels: {} },
  );

  const rows = await ctx.listAudit([{ scope: 'read', on: { names: ['web'] } }]);

  expect(rows).toStrictEqual([]);
});
