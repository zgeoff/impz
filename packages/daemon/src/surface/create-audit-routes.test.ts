import { expect, onTestFinished, test } from 'bun:test';
import type { AccessGrant } from '@impz/api';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { call } from '@orpc/server';
import { writeApiCall } from '../platform/db/list-api-calls';
import { removeImp } from '../platform/db/list-imps';
import { writeAuditEntry } from '../platform/db/write-audit-entry';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { buildMockNewApiCall } from '../test-utils/platform/build-mock-new-api-call';
import { buildMockNewAuditEntry } from '../test-utils/platform/build-mock-new-audit-entry';
import { seedProjectImp } from '../test-utils/platform/seed-project-imp';
import { createAuditRoutes } from './create-audit-routes';
import { createImplementer } from './create-implementer';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const os = createImplementer({
    broker: { readSecretGeneration: () => Promise.resolve(null) },
    imps: harness.impd.imps,
    images: { readImage: () => Promise.resolve(undefined) },
    audit: { record: () => {} },
    now: () => Date.now(),
  });

  const routes = createAuditRoutes(os, harness.impd);

  const ctx = {
    createImps: async () => {
      const plain = await seedProjectImp(harness, { name: 'web' });
      const shop = await seedProjectImp(harness, { name: 'web', project: 'acme' });

      return { plain, shop };
    },
    listCalls: async (grants: AccessGrant[]) => {
      const calls = await call(
        routes.calls,
        {},
        {
          context: { principal: buildMockPrincipal({ grants }), ends: null },
          path: ['audit', 'calls'],
        },
      );

      return calls.map((each) => each.procedure);
    },
    listAudit: async (grants: AccessGrant[]) => {
      const rows = await call(
        routes.list,
        {},
        {
          context: { principal: buildMockPrincipal({ grants }), ends: null },
          path: ['audit', 'list'],
        },
      );

      return rows.map((each) => each.path);
    },
    db: harness.db,
  };

  return ctx;
}

test('#audit.calls shows the calls on a project imp to a grant naming that project', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeApiCall(
    ctx.db,
    buildMockNewApiCall({ procedure: 'imps.plain', impName: 'web', impId: imps.plain.id }),
  );

  await writeApiCall(
    ctx.db,
    buildMockNewApiCall({
      procedure: 'imps.shop',
      impName: 'web',
      impId: imps.shop.id,
      impProject: 'acme',
    }),
  );

  const seen = await ctx.listCalls([{ scope: 'read', on: { projects: ['acme'] } }]);

  expect(seen).toStrictEqual(['imps.shop']);
});

test('#audit.calls hides the calls on a project imp from a names grant that matches its name only', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeApiCall(
    ctx.db,
    buildMockNewApiCall({ procedure: 'imps.plain', impName: 'web', impId: imps.plain.id }),
  );

  await writeApiCall(
    ctx.db,
    buildMockNewApiCall({
      procedure: 'imps.shop',
      impName: 'web',
      impId: imps.shop.id,
      impProject: 'acme',
    }),
  );

  const seen = await ctx.listCalls([{ scope: 'read', on: { names: ['web'] } }]);

  expect(seen).toStrictEqual(['imps.plain']);
});

test('#audit.calls shows every call, even one that names no imp, to a grant on every imp', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeApiCall(
    ctx.db,
    buildMockNewApiCall({ procedure: 'imps.plain', impName: 'web', impId: imps.plain.id }),
  );

  await writeApiCall(
    ctx.db,
    buildMockNewApiCall({ procedure: 'tokens.list', impName: null, impId: null }),
  );

  const seen = await ctx.listCalls([{ scope: 'read', on: 'all' }]);

  expect(seen).toStrictEqual(['tokens.list', 'imps.plain']);
});

test('#audit.calls keeps showing the calls on a destroyed imp, by the name and project they recorded', async () => {
  const ctx = await setupTest();

  await ctx.createImps();

  await writeApiCall(
    ctx.db,
    buildMockNewApiCall({
      procedure: 'imps.gone',
      impName: 'old',
      impId: 'destroyed-id',
      impProject: 'acme',
    }),
  );

  const byProject = await ctx.listCalls([{ scope: 'read', on: { projects: ['acme'] } }]);
  const byName = await ctx.listCalls([{ scope: 'read', on: { names: ['old'] } }]);

  expect([byProject, byName]).toStrictEqual([['imps.gone'], []]);
});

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
    'acme',
  );

  const byProject = await ctx.listAudit([{ scope: 'read', on: { projects: ['acme'] } }]);
  const byName = await ctx.listAudit([{ scope: 'read', on: { names: ['web'] } }]);

  expect([byProject, byName]).toStrictEqual([['/shop'], ['/plain']]);
});

test('#audit.list keeps showing the broker entries of a destroyed project imp to a grant naming that project only', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeAuditEntry(
    ctx.db,
    buildMockNewAuditEntry({ impId: imps.shop.id, impName: 'web', path: '/shop' }),
    'acme',
  );

  await removeImp(ctx.db, imps.shop.id);

  const byProject = await ctx.listAudit([{ scope: 'read', on: { projects: ['acme'] } }]);
  const byName = await ctx.listAudit([{ scope: 'read', on: { names: ['web'] } }]);

  expect([byProject, byName]).toStrictEqual([['/shop'], []]);
});

test('#audit.list shows a broker entry written after the imp was destroyed to a grant naming its project only', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await removeImp(ctx.db, imps.shop.id);

  await writeAuditEntry(
    ctx.db,
    buildMockNewAuditEntry({ impId: imps.shop.id, impName: 'web', path: '/late' }),
    'acme',
  );

  const byProject = await ctx.listAudit([{ scope: 'read', on: { projects: ['acme'] } }]);
  const byName = await ctx.listAudit([{ scope: 'read', on: { names: ['web'] } }]);

  expect([byProject, byName]).toStrictEqual([['/late'], []]);
});
