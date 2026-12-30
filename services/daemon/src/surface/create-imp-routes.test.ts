import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { call } from '@orpc/server';
import { isRecord } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import type { Principal } from '../platform/caller/types';
import { readImpByRef } from '../platform/db/read-imp-by-ref';
import { updateImpSettings } from '../platform/db/update-imp-settings';
import { readCallAudit } from '../services/access/audit/read-call-audit';
import { removeTokenRecord, writeTokenRecord } from '../services/access/storage/list-token-records';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../test-utils/identity/build-mock-token-record';
import { createTestAccess } from '../test-utils/identity/create-test-access';
import { getStubPid } from '../test-utils/imps/get-stub-pid';
import { buildStatementLog } from '../test-utils/platform/build-statement-log';
import { seedDeletedUser } from '../test-utils/platform/seed-deleted-user';
import { seedImpExposure } from '../test-utils/platform/seed-imp-exposure';
import { seedOAuthUser } from '../test-utils/platform/seed-oauth-user';
import { seedProjectImp } from '../test-utils/platform/seed-project-imp';
import { seedServicePort } from '../test-utils/platform/seed-service-port';
import { runArtifactRetention } from '../test-utils/vm/run-artifact-retention';
import { buildCallerImps } from './build-caller-imps';
import { createImpRoutes } from './create-imp-routes';
import { createImplementer } from './create-implementer';

type Ctx = Awaited<ReturnType<typeof setupTest>>;

interface CreateInput {
  readonly name: string;
  readonly image: string;
  readonly project?: string;
  readonly networks?: string[] | undefined;
}

interface ForkInput {
  readonly source: string;
  readonly name: string;
  readonly project?: string | null;
}

interface UpdateInput {
  readonly name: string;
  readonly httpPort?: number;
  readonly project?: string | null;
  readonly labels?: Record<string, string>;
}

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const gate = {
    isArmed: false,
    reached: Promise.withResolvers<void>(),
    released: Promise.withResolvers<void>(),
  };

  onTestFinished(() => {
    gate.released.resolve();
  });

  // the disk budget reads the usage first in a create, after the route has checked the image
  const harness = await startTestImpd(stack, {
    boundaries: {
      readDiskSpace: async () => {
        if (gate.isArmed) {
          gate.isArmed = false;

          gate.reached.resolve();

          await gate.released.promise;
        }

        return { usedBytes: 0, availableBytes: 1024 ** 4 };
      },
    },
  });

  const imps = harness.impd.imps;

  const access = createTestAccess({
    db: harness.db,
    imps,
    readImp: imps.readImpRecordByRef,
    readSecretGeneration: harness.impd.broker.readSecretGeneration,
    readImage: harness.impd.images.readImage,
    audit: harness.impd.audit,
  });

  const os = createImplementer({ access, now: () => Date.now() });
  const writtenRecords: string[] = [];
  const views = buildCallerImps({ access, imps }, harness.impd.apiParts.readViewImps, null);

  // a stand-in whose record write always fails, as a DNS provider that refuses the token does
  const routes = createImpRoutes(
    os,
    {
      ...harness.impd,
      access,
      creates: harness.impd.governed.creates,
      operations: harness.impd.governed.operations,
      db: harness.db,
      exposure: {
        expose: () => Promise.reject(new Error('the test exposes no imp')),
        unexpose: () => Promise.reject(new Error('the test unexposes no imp')),
        writeRecords: (hostLabel) => {
          writtenRecords.push(hostLabel);

          return Promise.resolve(`the DNS record for ${hostLabel} is not written yet`);
        },
      },
    },
    views,
  );

  return {
    routes,
    views,
    impd: harness.impd,
    listCalls: (principal: Principal, input: { readonly name?: string } = {}) =>
      readCallAudit(harness.impd, { principal, nowMs: Date.now() }, input),
    createForPrincipal: (principal: ReturnType<typeof buildMockPrincipal>) =>
      call(
        routes.create,
        { name: 'dev-a', networks: ['lab'] },
        { context: { principal, ends: null }, path: ['imps', 'create'] },
      ),
    createCaller: async (overrides: Partial<Principal> = {}) => {
      const token = buildMockTokenRecord();

      await writeTokenRecord(harness.db, token, []);

      return buildMockPrincipal({
        credentialId: token.id,
        revokedBy: [token.id],
        ...overrides,
      });
    },
    removeToken: (principal: Principal) => removeTokenRecord(harness.db, principal.credentialId),
    callStop: (principal: Principal, name: string) =>
      call(routes.stop, { name }, { context: { principal, ends: null }, path: ['imps', 'stop'] }),
    callSleep: (principal: Principal, name: string) =>
      call(routes.sleep, { name }, { context: { principal, ends: null }, path: ['imps', 'sleep'] }),
    callRemove: (principal: Principal, name: string) =>
      call(
        routes.remove,
        { name },
        { context: { principal, ends: null }, path: ['imps', 'remove'] },
      ),
    fake: harness.fake,
    advance: harness.advance,
    callCreate: (principal: Principal, input: CreateInput) =>
      call(routes.create, input, { context: { principal, ends: null }, path: ['imps', 'create'] }),
    callFork: (principal: Principal, input: ForkInput) =>
      call(routes.fork, input, { context: { principal, ends: null }, path: ['imps', 'fork'] }),
    client: harness.client,
    buildClient: harness.buildClient,
    holdNextCreate: () => {
      gate.isArmed = true;
    },
    reachedCreate: gate.reached.promise,
    releaseCreate: () => {
      gate.released.resolve();
    },

    // a caller with no row to remove, as a tailnet caller is
    updateImp: (input: UpdateInput) =>
      call(routes.update, input, {
        context: { principal: buildMockPrincipal({ revokedBy: [] }), ends: null },
        path: ['imps', 'update'],
      }),
    callUpdate: (principal: Principal, input: UpdateInput) =>
      call(routes.update, input, {
        context: { principal, ends: null },
        path: ['imps', 'update'],
      }),
    writtenRecords,
    createTestImage: harness.createTestImage,
    db: harness.db,
    storage: harness.storage,
  };
}

test('#imps.create makes an imp from the image an alias points at', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.client.images.alias({ alias: 'agent', image: 'base-1' });

  const imp = await createReadyImp(ctx.client, { name: 'dev', image: 'agent' });

  expect(imp.image).toBe('base-1');
});

test('#imps.create gives an existing imp the image it was made from after the alias moves', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.createTestImage('base-2');
  await ctx.client.images.alias({ alias: 'agent', image: 'base-1' });

  await createReadyImp(ctx.client, { name: 'old', image: 'agent' });

  await ctx.client.images.alias({ alias: 'agent', image: 'base-2' });

  await createReadyImp(ctx.client, { name: 'new', image: 'agent' });

  const [old, current] = await Promise.all([
    ctx.client.imps.get({ name: 'old' }),
    ctx.client.imps.get({ name: 'new' }),
  ]);

  expect([old.image, current.image]).toStrictEqual(['base-1', 'base-2']);
});

test('#imps.create checks a scoped caller and creates from one resolved record', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'secret', image: 'base-1' });

  await ctx.client.images.add({ imp: 'secret', name: 'tpl' });
  await ctx.client.images.alias({ alias: 'agent', image: 'base-1' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  ctx.holdNextCreate();

  const creating = createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'agent' });

  await ctx.reachedCreate;

  // the alias moves to a template the token may not copy, after the route has checked its image
  await ctx.client.images.alias({ alias: 'agent', image: 'tpl' });

  ctx.releaseCreate();

  const imp = await creating;

  expect(imp.image).toBe('base-1');
});

test('#imps.create refuses a scoped caller the template an alias points at', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'secret', image: 'base-1' });

  await ctx.client.images.add({ imp: 'secret', name: 'tpl' });
  await ctx.client.images.alias({ alias: 'agent', image: 'tpl' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'agent' });

  await expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('#imps.list shows a caller whose grant covers dev-* only the imps with no project that match', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev-a', image: 'base-1' });
  await createReadyImp(ctx.client, { name: 'prod-a', image: 'base-1' });
  await seedProjectImp(ctx, { name: 'dev-b', project: 'shop' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const listed = await ctx.buildClient(made.secret).imps.list();

  expect(listed.map((imp) => imp.name)).toStrictEqual(['dev-a']);
});

test('#imps.list shows a token with an exec grant on one name only that imp, and #imps.get answers NOT_FOUND for another', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev-a', image: 'base-1' });
  await createReadyImp(ctx.client, { name: 'prod-a', image: 'base-1' });

  const made = await ctx.client.tokens.create({
    name: 'dev',
    grants: [{ scope: 'exec', on: { names: ['dev-a'] } }],
  });

  const holder = ctx.buildClient(made.secret);

  const listed = await holder.imps.list();

  expect(listed.map((imp) => imp.name)).toStrictEqual(['dev-a']);

  await expect(holder.imps.get({ name: 'prod-a' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('#imps.create refuses a scoped caller the template of an imp that another imp has since replaced', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  await ctx.client.images.add({ imp: 'dev-src', name: 'tpl' });
  await ctx.client.imps.remove({ name: 'dev-src' });

  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'tpl' });

  await expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('#imps.create refuses a scoped caller the template of an imp that no longer exists', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  await ctx.client.images.add({ imp: 'dev-src', name: 'tpl' });
  await ctx.client.imps.remove({ name: 'dev-src' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'tpl' });

  await expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('#imps.create makes an imp for a scoped caller from the template of an imp it may manage', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  await ctx.client.images.add({ imp: 'dev-src', name: 'tpl' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });
  const imp = await createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'tpl' });

  expect(imp.name).toBe('dev-a');
});

test('#imps.create makes an imp for a host-wide manage caller from the template of an imp that no longer exists', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  await ctx.client.images.add({ imp: 'dev-src', name: 'tpl' });
  await ctx.client.imps.remove({ name: 'dev-src' });

  const imp = await createReadyImp(ctx.client, { name: 'dev-a', image: 'tpl' });

  expect(imp.name).toBe('dev-a');
});

test('#imps.create refuses a network to a principal with read on every imp and manage on some', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.networks.create({ name: 'lab' });

  const creating = ctx.createForPrincipal(
    buildMockPrincipal({
      revokedBy: [],
      grants: [
        { scope: 'read', on: 'all' },
        { scope: 'manage', on: { names: ['dev-*'] } },
      ],
    }),
  );

  await expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test.each([
  { title: 'project and name', refer: () => 'shop/pr-142' },
  { title: 'ID', refer: (id: string) => id },
])('#imps.get reaches an imp in a project by its $title', async (row) => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const imp = await call(
    ctx.routes.get,
    { name: row.refer(seeded.id) },
    { context: { principal, ends: null }, path: ['imps', 'get'] },
  );

  expect(imp.id).toBe(seeded.id);
});

test.each([
  { title: 'project and name', refer: () => 'shop/pr-142' },
  { title: 'ID', refer: (id: string) => id },
])('#imps.sleep reaches an imp in a project by its $title', async (row) => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const imp = await call(
    ctx.routes.sleep,
    { name: row.refer(seeded.id) },
    { context: { principal, ends: null }, path: ['imps', 'sleep'] },
  );

  expect(imp.state).toBe('sleeping');
});

test.each([
  { title: 'project and name', refer: () => 'shop/pr-142' },
  { title: 'ID', refer: (id: string) => id },
])('#imps.fork puts the fork of an imp named by $title in its project', async (row) => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const forked = await call(
    ctx.routes.fork,
    { source: row.refer(seeded.id), name: 'pr-143' },
    { context: { principal, ends: null }, path: ['imps', 'fork'] },
  );

  const fork = await readImpByRef(ctx.db, { kind: 'id', id: forked.id });

  expect(fork).toMatchObject({ name: 'pr-143', project: 'shop' });
});

test('#imps.fork puts the fork of an imp in a project in no project when the call names a null project', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  const forked = await call(
    ctx.routes.fork,
    { source: seeded.id, name: 'pr-143', project: null },
    { context: { principal, ends: null }, path: ['imps', 'fork'] },
  );

  const fork = await readImpByRef(ctx.db, { kind: 'id', id: forked.id });

  expect(fork).toMatchObject({ name: 'pr-143', project: null });
});

test('#imps.fork records a fork by its own ID, which a grant on its owner reaches, not a no-project imp that holds its name', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });
  await seedProjectImp(ctx, { name: 'dev' });

  const forker = buildMockPrincipal({
    revokedBy: [],
    id: { iss: 'host:test', sub: 'token:forker' },
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  await call(
    ctx.routes.fork,
    { source: 'shop/pr-142', name: 'dev' },
    { context: { principal: forker, ends: null }, path: ['imps', 'fork'] },
  );

  const reader = buildMockPrincipal({
    revokedBy: [],
    grants: [
      {
        scope: 'read',
        on: { owners: [{ iss: 'host:test', sub: 'token:forker' }] },
      },
    ],
  });

  const calls = await waitFor(async () => {
    const found = await ctx.listCalls(reader);

    expect(found).not.toBeEmpty();

    return found;
  });

  expect(calls.map((each) => [each.procedure, each.imp, each.outcome])).toStrictEqual([
    ['imps.fork', 'shop/dev', 'ok'],
  ]);
});

test('#imps.fork records a failed fork by its new name in the source project, not against a no-project imp of that name', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'dev' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const forking = call(
    ctx.routes.fork,
    { source: 'shop/missing', name: 'dev' },
    { context: { principal, ends: null }, path: ['imps', 'fork'] },
  );

  await expect(forking).rejects.toMatchObject({ code: 'NOT_FOUND' });

  const root = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  const all = await waitFor(async () => {
    const found = await ctx.listCalls(root);

    expect(found).not.toBeEmpty();

    return found;
  });

  const named = await ctx.listCalls(root, { name: 'dev' });

  expect({
    all: all.map((each) => [each.procedure, each.imp, each.outcome]),
    named: named.map((each) => each.procedure),
  }).toStrictEqual({ all: [['imps.fork', 'shop/dev', 'NOT_FOUND']], named: [] });
});

test('#imps.remove records the destroy of a project imp and a later call on it by its project and name', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'plot-7', project: 'orchard' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['orchard'] } }],
  });

  await call(
    ctx.routes.remove,
    { name: 'orchard/plot-7' },
    { context: { principal, ends: null }, path: ['imps', 'remove'] },
  );

  const again = call(
    ctx.routes.remove,
    { name: 'orchard/plot-7' },
    { context: { principal, ends: null }, path: ['imps', 'remove'] },
  );

  await expect(again).rejects.toMatchObject({ code: 'NOT_FOUND' });

  const calls = await waitFor(async () => {
    const found = await ctx.listCalls(principal);

    expect(found).toHaveLength(2);

    return found;
  });

  expect(calls.map((each) => [each.procedure, each.imp, each.outcome])).toStrictEqual([
    ['imps.remove', 'orchard/plot-7', 'NOT_FOUND'],
    ['imps.remove', 'orchard/plot-7', 'ok'],
  ]);
});

test('#imps.remove names a project imp by its project and name when its ID no longer matches', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const destroying = call(
    ctx.routes.remove,
    { name: 'shop/pr-142', id: '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b' },
    { context: { principal, ends: null }, path: ['imps', 'remove'] },
  );

  await expect(destroying).rejects.toMatchObject({
    code: 'CONFLICT',
    message: 'imp shop/pr-142 is no longer the imp with id 0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    data: { kind: 'imp', name: 'shop/pr-142', reason: 'id_changed' },
  });
});

test.each([['shop/pr-142'], ['shop/missing']])(
  '#imps.get fails %s with one not found for a caller whose grant names another project',
  async (name) => {
    const ctx = await setupTest();

    await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

    const principal = buildMockPrincipal({
      revokedBy: [],
      grants: [{ scope: 'manage', on: { projects: ['blog'] } }],
    });

    const getting = call(
      ctx.routes.get,
      { name },
      { context: { principal, ends: null }, path: ['imps', 'get'] },
    );

    await expect(getting).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: `imp ${name} not found`,
      data: { kind: 'imp', name },
    });
  },
);

test('#imps.get fails a reference to no imp for a caller whose grants reach every imp', async () => {
  const ctx = await setupTest();

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  const getting = call(
    ctx.routes.get,
    { name: 'shop/missing' },
    { context: { principal, ends: null }, path: ['imps', 'get'] },
  );

  await expect(getting).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { name: 'shop/missing' },
  });
});

test('#imps.update takes one lock for the two references of one imp', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);

  const calls = ['shop/pr-142', seeded.id].map((name) =>
    call(
      ctx.routes.update,
      { name },
      { context: { principal, ends: null }, path: ['imps', 'update'] },
    ),
  );

  await waitFor(() => {
    // the lock's holder and the two calls
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(3);
  });

  held.resolve();

  await holding;

  const updated = await Promise.all(calls);

  expect(updated.map((imp) => imp.id)).toStrictEqual([seeded.id, seeded.id]);
});

test('#imps.sleep records a call made by ID against the project and name of the imp', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  await call(
    ctx.routes.sleep,
    { name: seeded.id },
    { context: { principal, ends: null }, path: ['imps', 'sleep'] },
  );

  const calls = await waitFor(async () => {
    const found = await ctx.listCalls(principal);

    expect(found).not.toBeEmpty();

    return found;
  });

  expect(calls.map((each) => [each.procedure, each.imp, each.outcome])).toStrictEqual([
    ['imps.sleep', 'shop/pr-142', 'ok'],
  ]);
});

test.each([
  { route: 'stop', run: (ctx: Ctx) => ctx.callStop },
  { route: 'sleep', run: (ctx: Ctx) => ctx.callSleep },
  { route: 'remove', run: (ctx: Ctx) => ctx.callRemove },
])('it refuses a $route call whose token went while it waited on the imp’s lock', async (row) => {
  const ctx = await setupTest();

  const seeded = await seedProjectImp(ctx, {
    name: 'plot-7',
    isRunning: true,
  });

  const caller = await ctx.createCaller();

  const viewer = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  const before = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });

  invariant(before !== undefined);

  const held = Promise.withResolvers<void>();
  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);
  const waiting = row.run(ctx)(caller, seeded.id);
  const outcome = Promise.allSettled([waiting]);

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  await ctx.removeToken(caller);

  held.resolve();

  await holding;

  const [settled] = await outcome;
  const after = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });
  const calls = await ctx.listCalls(viewer);

  invariant(after !== undefined);

  const reason: unknown = settled.status === 'rejected' ? settled.reason : null;

  expect({
    settled: isRecord(reason) ? reason['code'] : 'resolved',
    row: after,
    isVmAlive: ctx.fake.alive.has(getStubPid(ctx.fake, after)),
    vmStops: ctx.fake.stops,
    outcomes: calls.map((each) => [each.procedure, each.outcome]),
  }).toStrictEqual({
    settled: 'UNAUTHORIZED',
    row: before,
    isVmAlive: true,
    vmStops: [],
    outcomes: [[`imps.${row.route}`, 'UNAUTHORIZED']],
  });
});

test('it refuses a stop of a dashboard session whose cookie expired while its call waited on the lock', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'plot-7', isRunning: true });

  const session = await ctx.createCaller({
    kind: 'dashboard',
    expiresAt: Date.now() + 300,
  });

  const held = Promise.withResolvers<void>();
  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);
  const waiting = ctx.callStop(session, seeded.id);
  const outcome = Promise.allSettled([waiting]);

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
    expect(Date.now()).toBeGreaterThan(session.expiresAt ?? 0);
  });

  held.resolve();

  await holding;

  const [settled] = await outcome;

  expect([settled, ctx.fake.stops]).toMatchObject([
    { status: 'rejected', reason: { code: 'FORBIDDEN' } },
    [],
  ]);
});

test('it refuses a stop of an oauth grant revoked while its call waited on the lock', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'plot-7', isRunning: true });

  await seedOAuthUser(ctx, 'grant-1');

  const grant = buildMockPrincipal({
    kind: 'oauth',
    credentialId: 'grant-1',
    revokedBy: ['grant-1'],
  });

  const held = Promise.withResolvers<void>();
  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);
  const waiting = ctx.callStop(grant, seeded.id);
  const outcome = Promise.allSettled([waiting]);

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  await seedDeletedUser(ctx, 'grant-1');

  held.resolve();

  await holding;

  const [settled] = await outcome;

  expect([settled, ctx.fake.stops]).toMatchObject([
    { status: 'rejected', reason: { code: 'UNAUTHORIZED' } },
    [],
  ]);
});

test.each([
  {
    title: 'the root token',
    overrides: { credentialId: 'root', revokedBy: ['root'] },
  },
  {
    title: 'a tailnet caller',
    overrides: { kind: 'tailnet' as const, revokedBy: [] },
  },
])('it still runs a stop of $title that waited on the lock', async (row) => {
  const ctx = await setupTest();

  const seeded = await seedProjectImp(ctx, {
    name: 'plot-7',
    isRunning: true,
  });

  const caller = buildMockPrincipal(row.overrides);
  const held = Promise.withResolvers<void>();
  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);
  const waiting = ctx.callStop(caller, seeded.id);

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  held.resolve();

  await holding;

  const stopped = await waiting;

  expect(stopped.state).toBe('stopped');
});

test('#imps.update refuses a move to another project by a token removed while it waited on the lock, and changes nothing', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'plot-7', isRunning: true });
  const caller = await ctx.createCaller();
  const before = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });

  const held = Promise.withResolvers<void>();
  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);

  const waiting = ctx.callUpdate(caller, {
    name: seeded.id,
    project: 'shop',
    labels: { tier: 'web' },
  });

  const outcome = Promise.allSettled([waiting]);

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  await ctx.removeToken(caller);

  held.resolve();

  await holding;

  const [settled] = await outcome;
  const after = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });

  expect(settled).toMatchObject({ status: 'rejected', reason: { code: 'UNAUTHORIZED' } });
  expect(after).toStrictEqual(before);
});

test('#imps.update decides a move to another project again on the grants its token’s row holds, and changes nothing', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'plot-7', isRunning: true });

  const token = buildMockTokenRecord({
    grants: [{ scope: 'manage', on: { names: ['plot-*'] } }],
  });

  await writeTokenRecord(ctx.db, token, []);

  // the grants the call started with reach every imp; the row's reach only imps with no project
  const caller = buildMockPrincipal({
    credentialId: token.id,
    revokedBy: [token.id],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  const before = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });

  const updating = ctx.callUpdate(caller, { name: seeded.id, project: 'shop' });

  await expect(updating).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const after = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });

  expect(after).toStrictEqual(before);
});

test('#imps.create refuses a token removed after the image was read, and leaves the image as it was', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const caller = await ctx.createCaller();

  // a use written at the later time would show in the image's row
  ctx.advance(60_000);

  const before = await ctx.db.selectFrom('artifacts').selectAll().execute();

  ctx.holdNextCreate();

  const creating = ctx.callCreate(caller, { name: 'dev-a', image: 'base-1' });
  const outcome = Promise.allSettled([creating]);

  await ctx.reachedCreate;

  await ctx.removeToken(caller);

  ctx.releaseCreate();

  const [settled] = await outcome;
  const after = await ctx.db.selectFrom('artifacts').selectAll().execute();
  const imps = await ctx.db.selectFrom('imps').select('name').execute();

  expect([settled, after, imps]).toMatchObject([
    { status: 'rejected', reason: { code: 'UNAUTHORIZED' } },
    before,
    [],
  ]);
});

test('#imps.create fails with NOT_FOUND when its image is removed after the route read it, and makes no imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const caller = await ctx.createCaller();

  ctx.holdNextCreate();

  const creating = ctx.callCreate(caller, { name: 'dev-a', image: 'base-1' });
  const outcome = Promise.allSettled([creating]);

  await ctx.reachedCreate;

  await ctx.client.images.remove({ name: 'base-1' });

  await runArtifactRetention(ctx);

  ctx.releaseCreate();

  const [settled] = await outcome;
  const imps = await ctx.db.selectFrom('imps').select('name').execute();

  expect([settled, imps]).toMatchObject([
    { status: 'rejected', reason: { code: 'NOT_FOUND', data: { kind: 'image', name: 'base-1' } } },
    [],
  ]);
});

test('#imps.fork refuses a token removed after the source was read, and leaves no fork behind and the image as it was', async () => {
  const ctx = await setupTest();
  const source = await seedProjectImp(ctx, { name: 'plot-7', isRunning: true });
  const caller = await ctx.createCaller();

  // a use written at the later time would show in the image's row
  ctx.advance(60_000);

  const before = await ctx.db.selectFrom('artifacts').selectAll().execute();

  ctx.holdNextCreate();

  const forking = ctx.callFork(caller, { source: source.id, name: 'plot-8' });
  const outcome = Promise.allSettled([forking]);

  await ctx.reachedCreate;

  await ctx.removeToken(caller);

  ctx.releaseCreate();

  const [settled] = await outcome;

  await runArtifactRetention(ctx);

  const after = await ctx.db.selectFrom('artifacts').selectAll().execute();
  const imps = await ctx.db.selectFrom('imps').select('name').execute();

  expect([settled, after, imps]).toMatchObject([
    { status: 'rejected', reason: { code: 'UNAUTHORIZED' } },
    before,
    [{ name: 'plot-7' }],
  ]);
});

test('#imps.create puts an imp in a project with its labels, and a get by project and name returns it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const created = await createReadyImp(ctx.client, {
    name: 'pr-142',
    image: 'base-1',
    project: 'shop',
    labels: { tier: 'web' },
  });

  const read = await ctx.client.imps.get({ name: 'shop/pr-142' });

  expect(read.id).toBe(created.id);
  expect([created.project, created.labels]).toStrictEqual(['shop', { tier: 'web' }]);
});

test('#imps.create serves an imp in a project at its host label', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const created = await createReadyImp(ctx.client, {
    name: 'pr-142',
    image: 'base-1',
    project: 'shop',
  });

  expect(created.url).toStartWith('http://pr-142--shop.imp.localhost:');
});

test.each([
  { title: 'a name of two characters', name: 'ab' },
  { title: 'a name that holds --', name: 'pr--142' },
])('#imps.create refuses $title in a project', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await expect(
    createReadyImp(ctx.client, { name: row.name, image: 'base-1', project: 'shop' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  const imps = await ctx.client.imps.list();

  expect(imps).toBeEmpty();
});

test('#imps.fork gives the fork the source’s project and labels when it names none', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, {
    name: 'pr-142',
    image: 'base-1',
    project: 'shop',
    labels: { tier: 'web' },
  });

  const fork = await ctx.client.imps.fork({ source: 'shop/pr-142', name: 'pr-143' });

  expect([fork.project, fork.labels]).toStrictEqual(['shop', { tier: 'web' }]);
});

test('#imps.fork gives the fork an address for each service of its source that has one', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const source = await createReadyImp(ctx.client, { name: 'shop', image: 'base' });

  await seedServicePort(ctx.db, source.id, { service: 'web', port: 3000 });
  await seedServicePort(ctx.db, source.id, { service: 'api', port: 4000 });

  await ctx.client.imps.fork({ source: 'shop', name: 'shop-two' });

  const urls = await ctx.client.imps.url({ name: 'shop-two' });

  expect(urls.services).toStrictEqual([
    {
      name: 'api',
      port: 4000,
      local: urls.local.replace('shop-two', 'api--shop-two'),
      https: null,
    },
    {
      name: 'web',
      port: 3000,
      local: urls.local.replace('shop-two', 'web--shop-two'),
      https: null,
    },
  ]);
});

test('#imps.fork gives the fork the project and labels it names', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, {
    name: 'pr-142',
    image: 'base-1',
    project: 'shop',
    labels: { tier: 'web' },
  });

  const fork = await ctx.client.imps.fork({
    source: 'shop/pr-142',
    name: 'pr-143',
    project: 'blog',
    labels: { env: 'dev' },
  });

  expect([fork.project, fork.labels]).toStrictEqual(['blog', { env: 'dev' }]);
});

test('#imps.update replaces the labels and leaves the project alone', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, {
    name: 'pr-142',
    image: 'base-1',
    project: 'shop',
    labels: { tier: 'web', env: 'dev' },
  });

  const updated = await ctx.client.imps.update({ name: 'shop/pr-142', labels: { tier: 'db' } });

  expect([updated.project, updated.labels]).toStrictEqual(['shop', { tier: 'db' }]);
});

test('#imps.update leaves the labels alone when it names none', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, {
    name: 'pr-142',
    image: 'base-1',
    project: 'shop',
    labels: { tier: 'web' },
  });

  const updated = await ctx.client.imps.update({ name: 'shop/pr-142', httpPort: 3000 });

  expect([updated.project, updated.labels]).toStrictEqual(['shop', { tier: 'web' }]);
});

test('#imps.update takes an imp out of its project with null and moves its host label', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const created = await createReadyImp(ctx.client, {
    name: 'pr-142',
    image: 'base-1',
    project: 'shop',
  });

  const updated = await ctx.client.imps.update({ name: created.id, project: null });

  expect(updated).toMatchObject({
    id: created.id,
    url: expect.stringMatching(/^http:\/\/pr-142\.imp\.localhost:/v),
  });

  expect(updated.project).toBeUndefined();
});

test('#imps.update moves an imp into a project and its URL follows', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'pr-142', image: 'base-1' });

  const updated = await ctx.client.imps.update({ name: 'pr-142', project: 'shop' });

  expect(updated).toMatchObject({
    project: 'shop',
    url: expect.stringMatching(/^http:\/\/pr-142--shop\.imp\.localhost:/v),
  });
});

test('#imps.update refuses a move into a project that holds the name, and changes nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'pr-142', image: 'base-1', project: 'shop' });

  const moving = await createReadyImp(ctx.client, {
    name: 'pr-142',
    image: 'base-1',
    labels: { tier: 'web' },
  });

  await expect(
    ctx.client.imps.update({ name: moving.id, project: 'shop', labels: { tier: 'db' } }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });

  const after = await ctx.client.imps.get({ name: moving.id });

  expect([after.project, after.labels, after.url]).toStrictEqual([
    moving.project,
    moving.labels,
    moving.url,
  ]);
});

test('#imps.update refuses a move that takes the host label of another imp, and changes nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'pr-142--shop', image: 'base-1' });

  const moving = await createReadyImp(ctx.client, { name: 'pr-142', image: 'base-1' });

  await expect(ctx.client.imps.update({ name: moving.id, project: 'shop' })).rejects.toMatchObject({
    code: 'CONFLICT',
    message: expect.stringContaining('would share its host label with imp pr-142--shop'),
  });

  const after = await ctx.client.imps.get({ name: moving.id });

  expect([after.project, after.labels, after.url]).toStrictEqual([
    moving.project,
    moving.labels,
    moving.url,
  ]);
});

test.each([
  { title: 'a name of two characters', name: 'ab' },
  { title: 'a name that holds --', name: 'pr--142' },
])('#imps.update refuses to move an imp with $title into a project', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const moving = await createReadyImp(ctx.client, { name: row.name, image: 'base-1' });

  await expect(ctx.client.imps.update({ name: moving.id, project: 'shop' })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });

  const after = await ctx.client.imps.get({ name: moving.id });

  expect([after.project, after.labels, after.url]).toStrictEqual([
    moving.project,
    moving.labels,
    moving.url,
  ]);
});

test('#imps.update hides the state of a running imp that leaves the caller’s project while waiting', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);

  const updating = call(
    ctx.routes.update,
    { name: seeded.id, vcpus: seeded.vcpus + 1, labels: { tier: 'db' } },
    { context: { principal, ends: null }, path: ['imps', 'update'] },
  );

  const outcome = Promise.allSettled([updating]);

  await waitFor(() => {
    // the lock's holder and the call, which has passed the access check
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  await updateImpSettings(ctx.db, seeded.id, {
    cpu: seeded.cpu,
    vcpus: seeded.vcpus,
    httpPort: seeded.httpPort,
    project: 'blog',
  });

  held.resolve();

  await holding;

  const [settled] = await outcome;
  const after = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });

  expect([settled, after?.project, after?.labels]).toMatchObject([
    {
      status: 'rejected',
      reason: {
        code: 'NOT_FOUND',
        message: `imp ${seeded.id} not found`,
        data: { kind: 'imp', name: seeded.id },
      },
    },
    'blog',
    seeded.labels,
  ]);
});

test('#imps.update goes on for an imp that moved to another project of the caller while waiting', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop', 'blog'] } }],
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);

  const updating = call(
    ctx.routes.update,
    { name: seeded.id, httpPort: 3000 },
    { context: { principal, ends: null }, path: ['imps', 'update'] },
  );

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  await updateImpSettings(ctx.db, seeded.id, {
    cpu: seeded.cpu,
    vcpus: seeded.vcpus,
    httpPort: seeded.httpPort,
    project: 'blog',
  });

  held.resolve();

  await holding;

  const updated = await updating;

  expect({ project: updated.project, port: updated.httpPort }).toStrictEqual({
    project: 'blog',
    port: 3000,
  });
});

test('#imps.update uses the placement after waiting when the caller’s project still matches', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);

  const updating = call(
    ctx.routes.update,
    { name: 'shop/pr-142', httpPort: 3000 },
    { context: { principal, ends: null }, path: ['imps', 'update'] },
  );

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  await updateImpSettings(ctx.db, seeded.id, {
    cpu: seeded.cpu,
    vcpus: seeded.vcpus,
    httpPort: seeded.httpPort,
    labels: { tier: 'db' },
  });

  held.resolve();

  await holding;

  const updated = await updating;

  expect({ labels: updated.labels, port: updated.httpPort }).toStrictEqual({
    labels: { tier: 'db' },
    port: 3000,
  });
});

test('#imps.update requires one grant for the current and requested projects after waiting', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const caller = buildMockPrincipal({
    revokedBy: [],
    grants: [
      { scope: 'manage', on: { projects: ['shop', 'blog'] } },
      { scope: 'manage', on: { projects: ['stage'] } },
    ],
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);

  const outcome = Promise.allSettled([
    ctx.callUpdate(caller, { name: seeded.id, project: 'blog', labels: { target: 'blog' } }),
  ]);

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  await updateImpSettings(ctx.db, seeded.id, {
    cpu: seeded.cpu,
    vcpus: seeded.vcpus,
    httpPort: seeded.httpPort,
    project: 'stage',
  });

  held.resolve();

  await holding;

  const [settled] = await outcome;
  const after = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });

  expect([settled, after?.project, after?.labels]).toMatchObject([
    { status: 'rejected', reason: { code: 'FORBIDDEN' } },
    'stage',
    seeded.labels,
  ]);
});

test('#imps.fork inherits the later labels of a source still in the caller’s project', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);

  const forking = call(
    ctx.routes.fork,
    { source: 'shop/pr-142', name: 'pr-143' },
    { context: { principal, ends: null }, path: ['imps', 'fork'] },
  );

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  await updateImpSettings(ctx.db, seeded.id, {
    cpu: seeded.cpu,
    vcpus: seeded.vcpus,
    httpPort: seeded.httpPort,
    labels: { tier: 'db' },
  });

  held.resolve();

  await holding;
  await forking;

  const fork = await readImpByRef(ctx.db, { kind: 'name', project: 'shop', name: 'pr-143' });

  expect(fork?.labels).toStrictEqual({ tier: 'db' });
});

test('#imps.fork hides a creating source that leaves the caller’s project while waiting for its turn', async () => {
  const ctx = await setupTest();
  const source = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const caller = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(source.id, () => held.promise);

  const outcome = Promise.allSettled([
    ctx.callFork(caller, { source: 'shop/pr-142', name: 'pr-143' }),
  ]);

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(source.id)).toBe(2);
  });

  await updateImpSettings(ctx.db, source.id, {
    cpu: source.cpu,
    vcpus: source.vcpus,
    httpPort: source.httpPort,
    project: 'blog',
  });

  held.resolve();

  await holding;

  const [settled] = await outcome;

  expect(settled).toMatchObject({
    status: 'rejected',
    reason: { code: 'NOT_FOUND', message: 'imp shop/pr-142 not found' },
  });
});

test('#imps.update writes the public record of a public imp’s new host label and returns why it is not written yet', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  await seedImpExposure(ctx.db, seeded.id, { auth: 'none', user: null, hash: null });

  const updated = await ctx.updateImp({ name: 'shop/pr-142', project: null });

  expect([updated.warning, ctx.writtenRecords]).toStrictEqual([
    'the DNS record for pr-142 is not written yet',
    ['pr-142'],
  ]);
});

test.each([
  {
    title: 'a public imp’s update that keeps its host label',
    exposure: { auth: 'none', user: null, hash: null } as const,
    change: { httpPort: 3000 },
  },
  {
    title: 'a move of an imp that is not public',
    exposure: null,
    change: { project: null },
  },
])('#imps.update writes no public record for $title', async (row) => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  await seedImpExposure(ctx.db, seeded.id, row.exposure);

  const updated = await ctx.updateImp({ name: 'shop/pr-142', ...row.change });

  expect([updated.warning, ctx.writtenRecords]).toStrictEqual([undefined, []]);
});

test('#imps.fork refuses a fork that names a null project from a caller who may fork only into the source’s project, and makes no fork', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const forking = ctx.callFork(principal, { source: seeded.id, name: 'pr-143', project: null });

  await expect(forking).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const imps = await ctx.db.selectFrom('imps').select('name').execute();

  expect(imps).toStrictEqual([{ name: 'pr-142' }]);
});

test('#imps.create decides again on the grants its token’s row holds when it writes, and makes no imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const token = buildMockTokenRecord({ grants: [{ scope: 'manage', on: 'all' }] });

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({
    credentialId: token.id,
    revokedBy: [token.id],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  ctx.holdNextCreate();

  const creating = ctx.callCreate(caller, { name: 'pr-142', image: 'base-1', project: 'shop' });
  const outcome = Promise.allSettled([creating]);

  await ctx.reachedCreate;

  // the grants narrow to imps with no project after the access check, and the row is still there
  await removeTokenRecord(ctx.db, token.id);

  await writeTokenRecord(
    ctx.db,
    { ...token, grants: [{ scope: 'manage', on: { names: ['plot-*'] } }] },
    [],
  );

  ctx.releaseCreate();

  const [settled] = await outcome;
  const imps = await ctx.db.selectFrom('imps').select('name').execute();

  expect([settled, imps]).toMatchObject([
    { status: 'rejected', reason: { code: 'FORBIDDEN' } },
    [],
  ]);
});

test.each([
  { source: 'a template', image: 'tpl', networks: undefined },
  { source: 'a network', image: 'base-1', networks: ['lab'] },
])(
  '#imps.create decides $source again on the grants its token’s row holds when it writes, and makes no imp',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base-1');
    await ctx.client.networks.create({ name: 'lab' });

    await createReadyImp(ctx.client, { name: 'secret', image: 'base-1' });

    await ctx.client.images.add({ imp: 'secret', name: 'tpl' });

    const token = buildMockTokenRecord({ grants: [{ scope: 'manage', on: 'all' }] });

    await writeTokenRecord(ctx.db, token, []);

    const caller = buildMockPrincipal({
      credentialId: token.id,
      revokedBy: [token.id],
      grants: [{ scope: 'manage', on: 'all' }],
    });

    ctx.holdNextCreate();

    const creating = ctx.callCreate(caller, {
      name: 'dev-a',
      image: row.image,
      ...(row.networks !== undefined && { networks: [...row.networks] }),
    });

    const outcome = Promise.allSettled([creating]);

    await ctx.reachedCreate;

    // the grants still cover the new imp, and no longer what it is made from
    await removeTokenRecord(ctx.db, token.id);

    await writeTokenRecord(
      ctx.db,
      { ...token, grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] },
      [],
    );

    ctx.releaseCreate();

    const [settled] = await outcome;
    const imps = await ctx.db.selectFrom('imps').select('name').execute();

    expect([settled, imps]).toMatchObject([
      { status: 'rejected', reason: { code: 'FORBIDDEN' } },
      [{ name: 'secret' }],
    ]);
  },
);

test.each([
  { scope: 'manage', project: 'blog', code: 'NOT_FOUND' },
  { scope: 'read', project: 'shop', code: 'FORBIDDEN' },
] as const)(
  '#imps.fork answers $code after a token’s grants narrow before the fork is written',
  async (row) => {
    const ctx = await setupTest();
    const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });

    const token = buildMockTokenRecord({ grants: [{ scope: 'manage', on: 'all' }] });

    await writeTokenRecord(ctx.db, token, []);

    const caller = buildMockPrincipal({
      credentialId: token.id,
      revokedBy: [token.id],
      grants: [{ scope: 'manage', on: 'all' }],
    });

    ctx.holdNextCreate();

    const forking = ctx.callFork(caller, { source: seeded.id, name: 'pr-143' });
    const outcome = Promise.allSettled([forking]);

    await ctx.reachedCreate;
    await removeTokenRecord(ctx.db, token.id);

    await writeTokenRecord(
      ctx.db,
      { ...token, grants: [{ scope: row.scope, on: { projects: [row.project] } }] },
      [],
    );

    ctx.releaseCreate();

    const [settled] = await outcome;
    const imps = await ctx.db.selectFrom('imps').select('name').execute();
    const held = await ctx.impd.files.listFiles({ holder: ctx.impd.forkHold.holder });

    expect([settled, imps, held]).toMatchObject([
      { status: 'rejected', reason: { code: row.code } },
      [{ name: 'pr-142' }],
      [],
    ]);
  },
);

test('#imps.remove refuses a destroy of an imp that moved out of the caller’s project while the call waited on the lock, and leaves the imp and its VM', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);
  const destroying = ctx.callRemove(principal, seeded.id);
  const outcome = Promise.allSettled([destroying]);

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  await updateImpSettings(ctx.db, seeded.id, {
    cpu: seeded.cpu,
    vcpus: seeded.vcpus,
    httpPort: seeded.httpPort,
    project: 'blog',
  });

  held.resolve();

  await holding;

  const [settled] = await outcome;
  const after = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });

  invariant(after !== undefined);

  const reason: unknown = settled.status === 'rejected' ? settled.reason : null;

  expect({
    settled: reason,
    project: after.project,
    isVmAlive: ctx.fake.alive.has(getStubPid(ctx.fake, after)),
    vmStops: ctx.fake.stops,
  }).toMatchObject({
    settled: { code: 'NOT_FOUND' },
    project: 'blog',
    isVmAlive: true,
    vmStops: [],
  });
});

test('#imps.fork hides a source that moves outside the caller’s project before the fork is written', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  ctx.holdNextCreate();

  const forking = ctx.callFork(principal, { source: seeded.id, name: 'pr-143' });
  const outcome = Promise.allSettled([forking]);

  // the call may copy the source as it is here, and its copy starts after this
  await ctx.reachedCreate;

  await updateImpSettings(ctx.db, seeded.id, {
    cpu: seeded.cpu,
    vcpus: seeded.vcpus,
    httpPort: seeded.httpPort,
    project: 'blog',
  });

  const log = buildStatementLog(ctx.db);

  ctx.releaseCreate();

  const [settled] = await outcome;
  const imps = await ctx.db.selectFrom('imps').select(['name', 'project']).execute();
  const held = await ctx.impd.files.listFiles({ holder: ctx.impd.forkHold.holder });

  expect([settled, imps, log.readWriteTransaction('imps'), held]).toMatchObject([
    {
      status: 'rejected',
      reason: {
        code: 'NOT_FOUND',
        message: `imp ${seeded.id} not found`,
        data: { kind: 'imp', name: seeded.id },
      },
    },
    [{ name: 'pr-142', project: 'blog' }],
    [],
    [],
  ]);
});

test.each([
  { changed: 'labels', placement: { labels: { tier: 'db' } } },
  { changed: 'project', placement: { project: 'blog' } },
])(
  '#imps.fork refuses a visible source whose $changed changed after capture before inserting a fork',
  async (row) => {
    const ctx = await setupTest();
    const source = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });

    const principal = buildMockPrincipal({
      revokedBy: [],
      grants: [{ scope: 'manage', on: { projects: ['shop', 'blog'] } }],
    });

    ctx.holdNextCreate();

    const forking = ctx.callFork(principal, { source: source.id, name: 'pr-143' });
    const outcome = Promise.allSettled([forking]);

    await ctx.reachedCreate;

    await updateImpSettings(ctx.db, source.id, {
      cpu: source.cpu,
      vcpus: source.vcpus,
      httpPort: source.httpPort,
      ...row.placement,
    });

    const log = buildStatementLog(ctx.db);

    ctx.releaseCreate();

    const [settled] = await outcome;
    const fork = await readImpByRef(ctx.db, { kind: 'name', project: 'shop', name: 'pr-143' });

    expect([settled, fork, log.readWriteTransaction('imps')]).toMatchObject([
      { status: 'rejected', reason: { code: 'CONFLICT' } },
      undefined,
      [],
    ]);
  },
);

test('#imps.fork returns a private imp in the legacy fork response for an exposed source', async () => {
  const ctx = await setupTest();

  const source = await seedProjectImp(ctx, {
    name: 'observatory',
    project: 'science',
    isRunning: true,
  });

  await seedImpExposure(ctx.db, source.id, { auth: 'token', user: null, hash: 'example-hash' });

  const fork = await ctx.client.imps.fork({ source: source.id, name: 'observatory-copy' });
  const original = await ctx.client.imps.get({ name: source.id });

  expect({
    public: fork.public,
    sourcePublic: original.public,
    leftField: Object.hasOwn(fork, 'left'),
    grantsNotCopied: fork.grantsNotCopied,
  }).toStrictEqual({
    public: undefined,
    sourcePublic: { auth: 'token' },
    leftField: false,
    grantsNotCopied: [],
  });
});

test('#imps.fork tells the caller about each secret it could not copy', async () => {
  const ctx = await setupTest();
  const source = await seedProjectImp(ctx, { name: 'marble', project: 'shop', isRunning: true });

  await ctx.client.secrets.add({
    name: 'archive',
    kind: 'github',
    value: 'ghp_testmaterial000001',
  });

  await ctx.client.secrets.add({ name: 'publish', kind: 'npm', value: 'npm_testmaterial000002' });
  await ctx.client.grants.add({ name: source.id, secret: 'archive' });
  await ctx.client.grants.add({ name: source.id, secret: 'publish' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
    grantable: [],
  });

  const fork = await ctx.callFork(principal, { source: source.id, name: 'granite' });

  expect(fork.grantsNotCopied).toStrictEqual([
    { secret: 'archive', reason: 'not-grantable' },
    { secret: 'publish', reason: 'not-grantable' },
  ]);
});

test('#imps.fork copies no grant once the token that called it no longer manages every imp', async () => {
  const ctx = await setupTest();
  const source = await seedProjectImp(ctx, { name: 'marble', project: 'shop', isRunning: true });

  await ctx.client.secrets.add({
    name: 'archive',
    kind: 'github',
    value: 'ghp_testmaterial000001',
  });

  await ctx.client.grants.add({ name: source.id, secret: 'archive' });

  const token = buildMockTokenRecord({ grants: [{ scope: 'manage', on: 'all' }] });

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({
    credentialId: token.id,
    revokedBy: [token.id],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  ctx.holdNextCreate();

  const forking = ctx.callFork(caller, { source: source.id, name: 'granite' });

  await ctx.reachedCreate;
  await removeTokenRecord(ctx.db, token.id);

  await writeTokenRecord(
    ctx.db,
    { ...token, grants: [{ scope: 'manage', on: { projects: ['shop'] } }] },
    [],
  );

  ctx.releaseCreate();

  const fork = await forking;
  const copied = await ctx.client.grants.list({ name: fork.id });

  expect({ copied, left: fork.grantsNotCopied }).toStrictEqual({
    copied: [],
    left: [{ secret: 'archive', reason: 'not-grantable' }],
  });
});

test('#readCallerImp refuses an imp that left the reader’s project before presentation without extra fields', async () => {
  const ctx = await setupTest();
  const imp = await seedProjectImp(ctx, { name: 'ash', project: 'garden' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'read', on: { projects: ['garden'] } }],
  });

  const original = await ctx.impd.imps.readImp({ kind: 'resolved', imp });

  await updateImpSettings(ctx.db, imp.id, {
    cpu: imp.cpu,
    vcpus: imp.vcpus,
    httpPort: imp.httpPort,
    project: 'studio',
  });

  const shown = ctx.views.readCallerImp({ principal, nowMs: Date.now() }, original);

  await expect(shown).rejects.toMatchObject({ code: 'NOT_FOUND' });
});
