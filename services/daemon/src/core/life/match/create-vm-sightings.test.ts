import { expect, test } from 'bun:test';
import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import { createVMSightings } from './create-vm-sightings';

function setupTest() {
  const state: {
    now: number;
    gone: ReadonlySet<string>;
    threads: readonly number[];
    holdNextProbe: Promise<void> | null;
  } = { now: 0, gone: new Set(), threads: [], holdNextProbe: null };

  return {
    state,
    sightings: createVMSightings({
      now: () => state.now,
      probeVm: async (handle) => {
        const hold = state.holdNextProbe;

        state.holdNextProbe = null;

        await hold;

        return !state.gone.has(handle.vmId);
      },
      threads: { readThreadIds: () => Promise.resolve(state.threads) },
    }),
  };
}

test('#readLastSeenAt answers null for a VM that no look saw', () => {
  const ctx = setupTest();

  expect(ctx.sightings.readLastSeenAt('v_10')).toBeNull();
});

test('#readLastSeenAt answers the time of the last look at the VM', async () => {
  const ctx = setupTest();
  const vm = buildFirecrackerHandle('v_10');

  ctx.state.now = 1000;

  await ctx.sightings.lookAt('a', vm);

  ctx.state.now = 4000;

  await ctx.sightings.lookAt('a', vm);

  expect(ctx.sightings.readLastSeenAt('v_10')).toStrictEqual(new Date(4000));
});

test('#readLastSeenAt answers the last look after the clock moved back', async () => {
  const ctx = setupTest();
  const vm = buildFirecrackerHandle('v_10');

  ctx.state.now = 4000;

  await ctx.sightings.lookAt('a', vm);

  ctx.state.now = 3000;

  await ctx.sightings.lookAt('a', vm);

  expect(ctx.sightings.readLastSeenAt('v_10')).toStrictEqual(new Date(3000));
});

test('#readLastSeenAt keeps the last time that the VM was alive', async () => {
  const ctx = setupTest();
  const vm = buildFirecrackerHandle('v_10');

  ctx.state.now = 1000;

  await ctx.sightings.lookAt('a', vm);

  ctx.state.now = 4000;

  ctx.state.gone = new Set(['v_10']);

  await ctx.sightings.lookAt('a', vm);

  expect(ctx.sightings.readLastSeenAt('v_10')).toStrictEqual(new Date(1000));
});

test('#listThreadOwners lists the VM that had the thread at an earlier look', async () => {
  const ctx = setupTest();
  const vm = buildFirecrackerHandle('v_10');

  ctx.state.threads = [10, 4242];

  await ctx.sightings.lookAt('a', vm);

  ctx.state.threads = [10];

  await ctx.sightings.lookAt('a', vm);

  expect(ctx.sightings.listThreadOwners(4242)).toStrictEqual(['v_10']);
});

test('#listThreadOwners lists no VM for a thread that none had', async () => {
  const ctx = setupTest();

  ctx.state.threads = [10, 4242];

  await ctx.sightings.lookAt('a', buildFirecrackerHandle('v_10'));

  expect(ctx.sightings.listThreadOwners(7777)).toStrictEqual([]);
});

test('#lookAtNew forgets the earlier VM of the imp, and keeps the VMs of others', async () => {
  const ctx = setupTest();

  ctx.state.threads = [4242];

  await ctx.sightings.lookAt('a', buildFirecrackerHandle('v_10'));
  await ctx.sightings.lookAt('b', buildFirecrackerHandle('v_20'));
  await ctx.sightings.lookAtNew('a', buildFirecrackerHandle('v_11'));

  expect(ctx.sightings.listThreadOwners(4242)).toStrictEqual(['v_20', 'v_11']);
});

test('#lookAt leaves out a VM that the next one replaced while the look was under way', async () => {
  const ctx = setupTest();
  const release = Promise.withResolvers<void>();
  const earlier = buildFirecrackerHandle('v_10');

  ctx.state.threads = [4242];

  await ctx.sightings.lookAt('a', earlier);

  ctx.state.holdNextProbe = release.promise;

  const looking = ctx.sightings.lookAt('a', earlier);

  await ctx.sightings.lookAtNew('a', buildFirecrackerHandle('v_11'));

  release.resolve();

  await looking;

  expect(ctx.sightings.listThreadOwners(4242)).toStrictEqual(['v_11']);
});

test('#forgetGone forgets a VM that is gone, and keeps one that lives or is named', async () => {
  const ctx = setupTest();

  ctx.state.threads = [4242];

  await ctx.sightings.lookAt('a', buildFirecrackerHandle('v_gone'));
  await ctx.sightings.lookAt('b', buildFirecrackerHandle('v_named'));
  await ctx.sightings.lookAt('c', buildFirecrackerHandle('v_lives'));

  ctx.state.gone = new Set(['v_gone', 'v_named']);

  await ctx.sightings.forgetGone(new Set(['v_named']));

  expect(ctx.sightings.listThreadOwners(4242)).toStrictEqual(['v_named', 'v_lives']);
});
