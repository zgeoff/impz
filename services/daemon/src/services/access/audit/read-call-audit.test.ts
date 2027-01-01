import { expect, onTestFinished, test } from 'bun:test';
import type { AccessGrant } from '@impz/api';
import { createImpClient } from '@impz/client';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import { createToken } from '../../../test-utils/identity/create-token';
import { writeApiCall } from '../../../test-utils/identity/write-api-call';
import { buildMockNewApiCall } from '../../../test-utils/platform/build-mock-new-api-call';
import { seedProjectImp } from '../../../test-utils/platform/seed-project-imp';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const listCalls = async (grants: AccessGrant[], name?: string) => {
    const token = await createToken(
      harness.impd.tokens,
      { name: 'audit-reader', grants },
      buildMockPrincipal(),
    );

    const caller = createImpClient({
      url: 'http://impd.test',
      token: token.secret,
      fetch: (request) => harness.impd.api.app.handle(request),
    });

    const input = name === undefined ? {} : { name };

    return caller.audit.calls(input);
  };

  return {
    createImps: async () => {
      const plain = await seedProjectImp(harness, { name: 'web' });
      const shop = await seedProjectImp(harness, { name: 'web', project: 'acme' });

      return { plain, shop };
    },
    listCalls,
    listProcedures: async (grants: AccessGrant[]) => {
      const calls = await listCalls(grants);

      return calls.map((each) => each.procedure);
    },
    db: harness.db,
  };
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

  const seen = await ctx.listProcedures([{ scope: 'read', on: { projects: ['acme'] } }]);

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

  const seen = await ctx.listProcedures([{ scope: 'read', on: { names: ['web'] } }]);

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

  const seen = await ctx.listProcedures([{ scope: 'read', on: 'all' }]);

  expect(seen).toStrictEqual(['tokens.list', 'imps.plain']);
});

test('#audit.calls shows the calls of a live imp named by its project and name, and none of a destroyed imp that held the name', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeApiCall(
    ctx.db,
    buildMockNewApiCall({
      procedure: 'imps.predecessor',
      impName: 'web',
      impId: 'destroyed-id',
      impProject: 'acme',
    }),
  );

  await writeApiCall(
    ctx.db,
    buildMockNewApiCall({
      procedure: 'imps.replacement',
      impName: 'web',
      impId: imps.shop.id,
      impProject: 'acme',
    }),
  );

  const calls = await ctx.listCalls([{ scope: 'read', on: { projects: ['acme'] } }], 'acme/web');

  expect(calls.map((each) => each.procedure)).toStrictEqual(['imps.replacement']);
});

test('#audit.calls keeps showing the calls on a destroyed imp to a grant naming its project', async () => {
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

  const calls = await ctx.listCalls([{ scope: 'read', on: { projects: ['acme'] } }]);

  expect(calls).toStrictEqual([
    {
      at: expect.any(Date),
      procedure: 'imps.gone',
      actor: 'token',
      actorName: expect.any(String),
      imp: 'acme/old',
      outcome: 'ok',
      durationMs: expect.any(Number),
    },
  ]);
});

test('#audit.calls keeps showing the calls on a destroyed project imp to a grant on its project and name', async () => {
  const ctx = await setupTest();

  await writeApiCall(
    ctx.db,
    buildMockNewApiCall({
      procedure: 'imps.remove',
      impName: 'pr-142',
      impId: 'destroyed-id',
      impProject: 'shop',
    }),
  );

  const calls = await ctx.listCalls([
    { scope: 'read', on: { projects: ['shop'], names: ['pr-*'] } },
  ]);

  expect(calls.map((each) => each.procedure)).toStrictEqual(['imps.remove']);
});

test('#audit.calls hides the calls on a destroyed project imp from a names grant matching its name', async () => {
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

  const calls = await ctx.listCalls([{ scope: 'read', on: { names: ['old'] } }]);

  expect(calls).toStrictEqual([]);
});
