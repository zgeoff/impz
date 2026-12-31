import { expect, test } from 'bun:test';
import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import { createVMSightings } from './create-vm-sightings';

function setupTest() {
  const state: { now: number; alive: boolean; threads: readonly number[] } = {
    now: 0,
    alive: true,
    threads: [],
  };

  return {
    state,
    sightings: createVMSightings({
      now: () => state.now,
      probeVm: () => Promise.resolve(state.alive),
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

  await ctx.sightings.lookAt(vm);

  ctx.state.now = 4000;

  await ctx.sightings.lookAt(vm);

  expect(ctx.sightings.readLastSeenAt('v_10')).toStrictEqual(new Date(4000));
});

test('#readLastSeenAt keeps the last time that the VM was alive', async () => {
  const ctx = setupTest();
  const vm = buildFirecrackerHandle('v_10');

  ctx.state.now = 1000;

  await ctx.sightings.lookAt(vm);

  ctx.state.now = 4000;
  ctx.state.alive = false;

  await ctx.sightings.lookAt(vm);

  expect(ctx.sightings.readLastSeenAt('v_10')).toStrictEqual(new Date(1000));
});

test('#listThreadOwners lists the VM that had the thread at an earlier look', async () => {
  const ctx = setupTest();
  const vm = buildFirecrackerHandle('v_10');

  ctx.state.threads = [10, 4242];

  await ctx.sightings.lookAt(vm);

  ctx.state.threads = [10];

  await ctx.sightings.lookAt(vm);

  expect(ctx.sightings.listThreadOwners(4242)).toStrictEqual(['v_10']);
});

test('#listThreadOwners lists no VM for a thread that none had', async () => {
  const ctx = setupTest();

  ctx.state.threads = [10, 4242];

  await ctx.sightings.lookAt(buildFirecrackerHandle('v_10'));

  expect(ctx.sightings.listThreadOwners(7777)).toStrictEqual([]);
});

test('#startPass forgets a VM that no longer runs, and keeps one that a start added meanwhile', async () => {
  const ctx = setupTest();

  ctx.state.threads = [4242];

  await ctx.sightings.lookAt(buildFirecrackerHandle('v_gone'));
  await ctx.sightings.lookAt(buildFirecrackerHandle('v_runs'));

  const finishPass = ctx.sightings.startPass();

  await ctx.sightings.lookAt(buildFirecrackerHandle('v_new'));

  finishPass(new Set(['v_runs']));

  expect(ctx.sightings.listThreadOwners(4242)).toStrictEqual(['v_runs', 'v_new']);
});
