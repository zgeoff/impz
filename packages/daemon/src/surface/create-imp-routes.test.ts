import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { call } from '@orpc/server';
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

  const os = createImplementer({
    broker: harness.impd.broker,
    imps: harness.impd.imps,
    images: harness.impd.images,
    audit: { record: () => {} },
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
