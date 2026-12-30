import { expect, onTestFinished, test } from 'bun:test';
import type { AccessGrant } from '@impz/api';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { call } from '@orpc/server';
import { createImage } from '../platform/db/create-image';
import { createImp, removeImp } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import { updateImpSettings } from '../platform/db/update-imp-settings';
import { writeAuditEntry } from '../platform/db/write-audit-entry';
import { writeApiCall } from '../services/access/storage/list-api-calls';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { buildMockNewImage } from '../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../test-utils/imps/build-mock-new-imp';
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
    db: harness.db,
    broker: { readSecretGeneration: () => Promise.resolve(null) },
    imps: harness.impd.imps,
    images: { readImage: () => Promise.resolve(undefined) },
    audit: { record: () => {} },
    now: () => Date.now(),
  });

  const routes = createAuditRoutes(os, harness.impd);

  const listCalls = (grants: AccessGrant[], name?: string) => {
    const input = name === undefined ? {} : { name };

    return call(routes.calls, input, {
      context: { principal: buildMockPrincipal({ grants }), ends: null },
      path: ['audit', 'calls'],
    });
  };

  const ctx = {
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
    listAudit: (grants: AccessGrant[]) =>
      call(
        routes.list,
        {},
        {
          context: { principal: buildMockPrincipal({ grants }), ends: null },
          path: ['audit', 'list'],
        },
      ),
    listBrokerHosts: async (grants: AccessGrant[], name?: string) => {
      const input = name === undefined ? {} : { name };
      const context = { principal: buildMockPrincipal({ grants }), ends: null };

      const sent = await call(routes.list, input, { context, path: ['audit', 'list'] });
      const refused = await call(routes.refused, input, { context, path: ['audit', 'refused'] });

      return { sent: sent.map((row) => row.host), refused: refused.map((row) => row.host) };
    },

    // one request that was sent and one that was refused
    writeBrokerRows: async (
      imp: Readonly<{ id: string; name: string; project: string | null }>,
      host: string,
    ) => {
      const named = { impId: imp.id, impName: imp.name, host };

      await writeAuditEntry(harness.db, buildMockNewAuditEntry(named), imp.project);

      await writeAuditEntry(
        harness.db,
        buildMockNewAuditEntry({ ...named, reason: 'egress-policy' }),
        imp.project,
      );
    },
    createOwnedImp: async () => {
      const image = await createImage(harness.db, buildMockNewImage());

      return createImp(
        harness.db,
        buildMockNewImp({
          name: 'web',
          project: 'shop',
          owner: { iss: 'host:test', sub: 'token:owner' },
          labels: { team: 'one' },
          imageName: image.name,
          imageArtifactId: image.id,
        }),
      );
    },
    updateImp: (imp: ImpRecord, change: Partial<Pick<ImpRecord, 'project' | 'labels'>>) =>
      updateImpSettings(harness.db, imp.id, {
        cpu: imp.cpu,
        vcpus: imp.vcpus,
        httpPort: imp.httpPort,
        ...change,
      }),
    db: harness.db,
  };

  return ctx;
}

test.each([
  { reader: 'the earlier project', on: { projects: ['shop'] }, hosts: [] },
  {
    reader: 'the project now',
    on: { projects: ['garden'] },
    hosts: ['later.test', 'earlier.test'],
  },
  {
    reader: 'the owner',
    on: { owners: [{ iss: 'host:test', sub: 'token:owner' }] },
    hosts: ['later.test', 'earlier.test'],
  },
  {
    reader: 'the labels',
    on: { labels: { team: 'one' } },
    hosts: ['later.test', 'earlier.test'],
  },
  { reader: 'every imp', on: 'all' as const, hosts: ['later.test', 'earlier.test'] },
])(
  'it answers $hosts for a live imp that changed project to a read grant on $reader',
  async (row) => {
    const ctx = await setupTest();
    const imp = await ctx.createOwnedImp();

    await ctx.writeBrokerRows(imp, 'earlier.test');

    const moved = await ctx.updateImp(imp, { project: 'garden' });

    await ctx.writeBrokerRows(moved, 'later.test');

    const grants: AccessGrant[] = [{ scope: 'read', on: row.on }];

    const seen = await ctx.listBrokerHosts(grants);

    expect(seen).toStrictEqual({ sent: [...row.hosts], refused: [...row.hosts] });
  },
);

test.each([
  { reader: 'the earlier project', on: { projects: ['shop'] }, hosts: ['earlier.test'] },
  { reader: 'the last project', on: { projects: ['garden'] }, hosts: ['later.test'] },
  { reader: 'every imp', on: 'all' as const, hosts: ['later.test', 'earlier.test'] },
])(
  'it answers $hosts for a removed imp that changed project to a read grant on $reader',
  async (row) => {
    const ctx = await setupTest();
    const imp = await ctx.createOwnedImp();

    await ctx.writeBrokerRows(imp, 'earlier.test');

    const moved = await ctx.updateImp(imp, { project: 'garden' });

    await ctx.writeBrokerRows(moved, 'later.test');

    await removeImp(ctx.db, imp.id);

    const grants: AccessGrant[] = [{ scope: 'read', on: row.on }];

    const seen = await ctx.listBrokerHosts(grants);

    expect(seen).toStrictEqual({ sent: [...row.hosts], refused: [...row.hosts] });
  },
);

test('it shows every broker entry of a named imp that changed project to a read grant on its project', async () => {
  const ctx = await setupTest();
  const imp = await ctx.createOwnedImp();

  await ctx.writeBrokerRows(imp, 'earlier.test');

  const moved = await ctx.updateImp(imp, { project: 'garden' });

  await ctx.writeBrokerRows(moved, 'later.test');

  const seen = await ctx.listBrokerHosts(
    [{ scope: 'read', on: { projects: ['garden'] } }],
    'garden/web',
  );

  const hosts = ['later.test', 'earlier.test'];

  expect(seen).toStrictEqual({ sent: hosts, refused: hosts });
});

test.each([
  { grant: 'read on every imp', scope: 'read' as const, on: 'all' as const, hosts: [] },
  { grant: 'exec on every imp', scope: 'exec' as const, on: 'all' as const, hosts: [] },
  { grant: 'manage on every name', scope: 'manage' as const, on: { names: ['*'] }, hosts: [] },
  {
    grant: 'management of the host',
    scope: 'manage' as const,
    on: 'all' as const,
    hosts: ['unknown.test'],
  },
])('it answers $hosts for broker entries of an unknown imp to $grant', async (row) => {
  const ctx = await setupTest();

  // how a row from before impd kept names is stored, when its imp was gone by then
  await ctx.writeBrokerRows({ id: 'gone-id', name: 'gone-id', project: null }, 'unknown.test');

  const grants: AccessGrant[] = [{ scope: row.scope, on: row.on }];

  const seen = await ctx.listBrokerHosts(grants);

  expect(seen).toStrictEqual({ sent: [...row.hosts], refused: [...row.hosts] });
});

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
    'acme',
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
    'acme',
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

test('#audit.list hides the broker entries of a destroyed project imp from a names grant matching its name', async () => {
  const ctx = await setupTest();
  const imps = await ctx.createImps();

  await writeAuditEntry(
    ctx.db,
    buildMockNewAuditEntry({ impId: imps.shop.id, impName: 'web', path: '/shop' }),
    'acme',
  );

  await removeImp(ctx.db, imps.shop.id);

  const rows = await ctx.listAudit([{ scope: 'read', on: { names: ['web'] } }]);

  expect(rows).toStrictEqual([]);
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
    'acme',
  );

  const rows = await ctx.listAudit([{ scope: 'read', on: { names: ['web'] } }]);

  expect(rows).toStrictEqual([]);
});
