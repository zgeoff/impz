import { expect, mock, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { call } from '@orpc/server';
import { waitFor } from '@zgeoff/testing';
import { readImpByRef } from '../platform/db/read-imp-by-ref';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { seedProjectImp } from '../test-utils/platform/seed-project-imp';
import { buildCallerImps } from './build-caller-imps';
import { createImpRoutes } from './create-imp-routes';
import { createImplementer } from './create-implementer';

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

  const record = mock(() => {});

  const os = createImplementer({
    broker: harness.impd.broker,
    imps: harness.impd.imps,
    images: harness.impd.images,
    audit: { record },
    now: () => Date.now(),
  });

  const routes = createImpRoutes(
    os,
    {
      ...harness.impd,
      exposure: {
        expose: () => Promise.reject(new Error('the test exposes no imp')),
        unexpose: () => Promise.reject(new Error('the test unexposes no imp')),
      },
    },
    buildCallerImps(harness.impd.imps),
  );

  return {
    record,
    routes,
    shopManager: buildMockPrincipal({
      grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
    }),
    impd: harness.impd,
    createProjectImp: async (project: string, name: string) => {
      const image = await harness.createTestImage('base-1');

      return harness.impd.imps.createImp({ name, image, project });
    },
    createForPrincipal: (principal: ReturnType<typeof buildMockPrincipal>) =>
      call(
        routes.create,
        { name: 'dev-a', networks: ['lab'] },
        { context: { principal, ends: null }, path: ['imps', 'create'] },
      ),
    client: harness.client,
    buildClient: harness.buildClient,
    holdNextCreate: () => {
      gate.isArmed = true;
    },
    reachedCreate: gate.reached.promise,
    releaseCreate: () => {
      gate.released.resolve();
    },
    createTestImage: harness.createTestImage,
    db: harness.db,
  };
}

test('#imps.create makes an imp from the image an alias points at', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.client.images.alias({ alias: 'agent', image: 'base-1' });

  const imp = await ctx.client.imps.create({ name: 'dev', image: 'agent' });

  expect(imp.image).toBe('base-1');
});

test('#imps.create gives an existing imp the image it was made from after the alias moves', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.createTestImage('base-2');
  await ctx.client.images.alias({ alias: 'agent', image: 'base-1' });
  await ctx.client.imps.create({ name: 'old', image: 'agent' });
  await ctx.client.images.alias({ alias: 'agent', image: 'base-2' });
  await ctx.client.imps.create({ name: 'new', image: 'agent' });

  const [old, current] = await Promise.all([
    ctx.client.imps.get({ name: 'old' }),
    ctx.client.imps.get({ name: 'new' }),
  ]);

  expect([old.image, current.image]).toStrictEqual(['base-1', 'base-2']);
});

test('#imps.create checks a scoped caller and creates from one resolved record', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.client.imps.create({ name: 'secret', image: 'base-1' });
  await ctx.client.images.add({ imp: 'secret', name: 'tpl' });
  await ctx.client.images.alias({ alias: 'agent', image: 'base-1' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  ctx.holdNextCreate();

  const creating = ctx.buildClient(made.secret).imps.create({ name: 'dev-a', image: 'agent' });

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
  await ctx.client.imps.create({ name: 'secret', image: 'base-1' });
  await ctx.client.images.add({ imp: 'secret', name: 'tpl' });
  await ctx.client.images.alias({ alias: 'agent', image: 'tpl' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = ctx.buildClient(made.secret).imps.create({ name: 'dev-a', image: 'agent' });

  expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('#imps.list shows a caller whose grant covers dev-* only the imps with no project that match', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.client.imps.create({ name: 'dev-a', image: 'base-1' });
  await ctx.client.imps.create({ name: 'prod-a', image: 'base-1' });

  await seedProjectImp(ctx, { name: 'dev-b', project: 'shop' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const listed = await ctx.buildClient(made.secret).imps.list();

  expect(listed.map((imp) => imp.name)).toStrictEqual(['dev-a']);
});

test('#imps.create refuses a scoped caller the template of an imp that another imp has since replaced', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.client.imps.create({ name: 'dev-src', image: 'base-1' });
  await ctx.client.images.add({ imp: 'dev-src', name: 'tpl' });
  await ctx.client.imps.destroy({ name: 'dev-src' });
  await ctx.client.imps.create({ name: 'dev-src', image: 'base-1' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = ctx.buildClient(made.secret).imps.create({ name: 'dev-a', image: 'tpl' });

  expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('#imps.create refuses a scoped caller the template of an imp that no longer exists', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.client.imps.create({ name: 'dev-src', image: 'base-1' });
  await ctx.client.images.add({ imp: 'dev-src', name: 'tpl' });
  await ctx.client.imps.destroy({ name: 'dev-src' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = ctx.buildClient(made.secret).imps.create({ name: 'dev-a', image: 'tpl' });

  expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('#imps.create makes an imp for a scoped caller from the template of an imp it may manage', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.client.imps.create({ name: 'dev-src', image: 'base-1' });
  await ctx.client.images.add({ imp: 'dev-src', name: 'tpl' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });
  const imp = await ctx.buildClient(made.secret).imps.create({ name: 'dev-a', image: 'tpl' });

  expect(imp.name).toBe('dev-a');
});

test('#imps.create makes an imp for a host-wide manage caller from the template of an imp that no longer exists', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.client.imps.create({ name: 'dev-src', image: 'base-1' });
  await ctx.client.images.add({ imp: 'dev-src', name: 'tpl' });
  await ctx.client.imps.destroy({ name: 'dev-src' });

  const imp = await ctx.client.imps.create({ name: 'dev-a', image: 'tpl' });

  expect(imp.name).toBe('dev-a');
});

test('#imps.create refuses a network to a principal with read on every imp and manage on some', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.networks.create({ name: 'lab' });

  const creating = ctx.createForPrincipal(
    buildMockPrincipal({
      grants: [
        { scope: 'read', on: 'all' },
        { scope: 'manage', on: { names: ['dev-*'] } },
      ],
    }),
  );

  expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test.each([
  { title: 'project and name', refer: () => 'shop/pr-142' },
  { title: 'ID', refer: (id: string) => id },
])('#imps.get reaches an imp in a project by its $title', async (row) => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const imp = await call(
    ctx.routes.get,
    { name: row.refer(seeded.id) },
    { context: { principal: ctx.shopManager, ends: null }, path: ['imps', 'get'] },
  );

  expect(imp.id).toBe(seeded.id);
});

test.each([
  { title: 'project and name', refer: () => 'shop/pr-142' },
  { title: 'ID', refer: (id: string) => id },
])('#imps.sleep reaches an imp in a project by its $title', async (row) => {
  const ctx = await setupTest();
  const seeded = await ctx.createProjectImp('shop', 'pr-142');

  const imp = await call(
    ctx.routes.sleep,
    { name: row.refer(seeded.id) },
    { context: { principal: ctx.shopManager, ends: null }, path: ['imps', 'sleep'] },
  );

  expect(imp.state).toBe('sleeping');
});

test.each([
  { title: 'project and name', refer: () => 'shop/pr-142' },
  { title: 'ID', refer: (id: string) => id },
])('#imps.fork puts the fork of an imp named by $title in its project', async (row) => {
  const ctx = await setupTest();
  const seeded = await ctx.createProjectImp('shop', 'pr-142');

  const forked = await call(
    ctx.routes.fork,
    { source: row.refer(seeded.id), name: 'pr-143' },
    { context: { principal: ctx.shopManager, ends: null }, path: ['imps', 'fork'] },
  );

  const fork = await readImpByRef(ctx.db, { kind: 'id', id: forked.id });

  expect(fork).toMatchObject({ name: 'pr-143', project: 'shop' });
});

test('#imps.fork records the new fork, not a no-project imp that holds the fork name', async () => {
  const ctx = await setupTest();
  const source = await ctx.createProjectImp('shop', 'pr-142');

  await ctx.impd.imps.createImp({ name: 'dev', image: source.image });

  const forked = await call(
    ctx.routes.fork,
    { source: 'shop/pr-142', name: 'dev' },
    { context: { principal: ctx.shopManager, ends: null }, path: ['imps', 'fork'] },
  );

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.fork',
      impName: 'dev',
      imp: { id: forked.id, project: 'shop' },
    }),
    null,
  );
});

test('#imps.fork records a failed fork against no imp, not a no-project imp that holds the fork name', async () => {
  const ctx = await setupTest();
  const source = await ctx.createProjectImp('shop', 'pr-142');
  const holder = await ctx.impd.imps.createImp({ name: 'dev', image: source.image });

  const forking = call(
    ctx.routes.fork,
    { source: 'shop/missing', name: 'dev' },
    { context: { principal: ctx.shopManager, ends: null }, path: ['imps', 'fork'] },
  );

  expect(forking).rejects.toThrow();

  await Promise.allSettled([forking]);

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({ procedure: 'imps.fork', impName: 'dev', imp: null }),
    expect.anything(),
  );

  expect(ctx.record).not.toHaveBeenCalledWith(
    expect.objectContaining({ imp: { id: holder.id, project: null } }),
    expect.anything(),
  );
});

test('#audit.calls shows the calls on a destroyed project imp by its project and name', async () => {
  const ctx = await setupTest();

  await ctx.createProjectImp('shop', 'pr-142');
  await ctx.client.imps.destroy({ name: 'shop/pr-142' });

  const calls = await waitFor(async () => {
    const found = await ctx.client.audit.calls({});

    expect(found.map((each) => each.procedure)).toContain('imps.destroy');

    return found;
  });

  expect(calls.find((each) => each.procedure === 'imps.destroy')?.imp).toBe('shop/pr-142');
});

test.each([['shop/pr-142'], ['shop/missing']])(
  '#imps.get fails %s with one not found for a caller whose grant names another project',
  async (name) => {
    const ctx = await setupTest();

    await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

    const principal = buildMockPrincipal({
      grants: [{ scope: 'manage', on: { projects: ['blog'] } }],
    });

    const getting = call(
      ctx.routes.get,
      { name },
      { context: { principal, ends: null }, path: ['imps', 'get'] },
    );

    expect(getting).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: `imp ${name} not found`,
      data: { kind: 'imp', name },
    });
  },
);

test('#imps.get fails a reference to no imp for a caller whose grants reach every imp', async () => {
  const ctx = await setupTest();

  const principal = buildMockPrincipal({ grants: [{ scope: 'manage', on: 'all' }] });

  const getting = call(
    ctx.routes.get,
    { name: 'shop/missing' },
    { context: { principal, ends: null }, path: ['imps', 'get'] },
  );

  expect(getting).rejects.toMatchObject({ code: 'NOT_FOUND', data: { name: 'shop/missing' } });
});

test('#imps.update takes one lock for the two references of one imp', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.lockImpId(seeded.id, () => held.promise);

  const calls = ['shop/pr-142', seeded.id].map((name) =>
    call(
      ctx.routes.update,
      { name },
      { context: { principal: ctx.shopManager, ends: null }, path: ['imps', 'update'] },
    ),
  );

  await waitFor(() => {
    // the lock's holder and the two calls
    expect(ctx.impd.imps.countLockQueue(seeded.id)).toBe(3);
  });

  held.resolve();

  await holding;

  const updated = await Promise.all(calls);

  expect(updated.map((imp) => imp.id)).toStrictEqual([seeded.id, seeded.id]);
});

test('#imps.sleep records a call made by ID against the imp ID, its name and its project', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createProjectImp('shop', 'pr-142');

  await call(
    ctx.routes.sleep,
    { name: seeded.id },
    { context: { principal: ctx.shopManager, ends: null }, path: ['imps', 'sleep'] },
  );

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.sleep',
      impName: 'pr-142',
      imp: { id: seeded.id, project: 'shop' },
    }),
    null,
  );
});
