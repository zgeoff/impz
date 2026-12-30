import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';

async function setupTest(options: TestImpdOptions = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, options);

  await ctx.createTestImage('base');

  return Object.assign(ctx, {
    create: (name: string) =>
      createReadyImp(ctx.client, { name, vcpus: 1, memoryMib: 512, image: 'base' }),

    // ends the VM of the next launch before its memory loads, and stops at the load that follows
    exitBeforeLoad: async (start: () => Promise<unknown>) => {
      const before = new Set(ctx.fake.alive);

      const launch = ctx.fake.holdCall('launch', 'after');
      const load = ctx.fake.holdCall('loadMemory', 'before');
      const started = start();

      await Promise.race([launch.reached, started]);

      const exited = [...ctx.fake.alive].find((pid) => !before.has(pid));

      invariant(exited !== undefined, 'the launch started no VM');

      ctx.fake.alive.delete(exited);
      launch.release();

      await Promise.race([load.reached, started]);

      return { load, started };
    },
  });
}

test('it keeps the RAM of a wake charged while its VM launches again', async () => {
  const ctx = await setupTest();
  const imp = await ctx.create('elm');

  await ctx.client.imps.sleep({ name: 'elm' });

  const wake = await ctx.exitBeforeLoad(() => ctx.client.imps.wake({ name: 'elm' }));
  const usage = await ctx.governor.readUsage();

  expect([ctx.governor.isAdmitted(imp.id), usage.usedMib]).toStrictEqual([true, 300]);

  wake.load.release();

  const woken = await wake.started;

  expect(woken).toMatchObject({ state: 'running' });
});

test('it keeps the pool pages of a wake promised while its VM launches again', async () => {
  const ctx = await setupTest({
    env: { IMP_HUGE_PAGES: '2M' },
    readHugePagePool: () => ({ totalMib: 512, freeMib: 512 }),
  });

  await ctx.create('elm');
  await ctx.client.imps.sleep({ name: 'elm' });

  const wake = await ctx.exitBeforeLoad(() => ctx.client.imps.wake({ name: 'elm' }));

  await expect(ctx.create('oak')).rejects.toThrow(/not enough 2 MiB pages/u);

  wake.load.release();

  const woken = await wake.started;

  expect(woken).toMatchObject({ state: 'running' });
});

test('it gives back the grant of a wake whose second launch fails', async () => {
  const ctx = await setupTest();

  await ctx.create('elm');
  await ctx.client.imps.sleep({ name: 'elm' });

  const launch = ctx.fake.holdCall('launch', 'after');
  const wake = ctx.client.imps.wake({ name: 'elm' });

  await launch.reached;

  ctx.fake.alive.clear();
  ctx.fake.queue('wake', 'fail');
  launch.release();

  const booted = await wake;
  const usage = await ctx.governor.readUsage();

  const charged = ctx.governor.listChargedVMs(booted.id);

  expect([booted.state, ctx.fake.alive.size, charged.length, usage.usedMib]).toStrictEqual([
    'running',
    1,
    1,
    300,
  ]);
});

test('it keeps a template restore charged while its VM launches again', async () => {
  const ctx = await setupTest({ env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' } });

  invariant(ctx.imps.bootTemplates);

  await ctx.imps.bootTemplates.buildTemplate({ vcpus: 1, memoryMib: 512 });

  const before = await ctx.governor.readUsage();
  const restore = await ctx.exitBeforeLoad(() => ctx.create('elm'));
  const usage = await ctx.governor.readUsage();

  expect([ctx.fake.restorePlans.length, usage.usedMib - before.usedMib]).toStrictEqual([2, 300]);

  restore.load.release();

  const made = await restore.started;

  expect(made).toMatchObject({ state: 'running' });
});

test('it launches the VM of a wake again on the one grant that the wake asked for', async () => {
  const ctx = await setupTest();

  await ctx.create('elm');
  await ctx.client.imps.sleep({ name: 'elm' });

  const admit = spyOn(ctx.governor, 'admit');

  onTestFinished(() => {
    admit.mockRestore();
  });

  const wake = await ctx.exitBeforeLoad(() => ctx.client.imps.wake({ name: 'elm' }));

  wake.load.release();

  await wake.started;

  expect({
    launches: ctx.fake.wakePlans.length,
    coldBoots: ctx.fake.bootPlans.length,
    grants: admit.mock.calls.length,
  }).toStrictEqual({ launches: 2, coldBoots: 1, grants: 1 });
});
