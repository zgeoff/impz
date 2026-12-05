import { expect, test } from 'bun:test';
import { awaitWithClock } from '@impz/shared/test-utils/await-with-clock';
import { createFakeClock } from '@zgeoff/testing/clock';
import { buildStubElasticGuest } from '../../test-utils/vm/build-stub-elastic-guest';
import { buildStubGuestMemory } from '../../test-utils/vm/build-stub-guest-memory';
import type { GuestMemory } from '../backends/firecracker/vm-runner';
import { getShrinkTargetMib, shrinkGuest } from './shrink-guest';

function setupTest(overrides: Partial<Parameters<typeof buildStubElasticGuest>[0]> = {}) {
  const clock = createFakeClock();

  const stub = buildStubElasticGuest({
    baseMib: 512,
    usedMib: 600,
    regionMib: 1024,
    pluggedMib: 1024,
    requestedMib: 1024,
    stepMib: 200,
    ...overrides,
  });

  return {
    clock,
    stub,
    getTarget: (memory: Readonly<GuestMemory>) => getShrinkTargetMib(memory),
    shrink: (isHeld: (memory: Readonly<GuestMemory>) => boolean) =>
      awaitWithClock(
        clock,
        shrinkGuest(
          stub.vm,
          { vmm: 'firecracker', vmId: 'v_dev' },
          { timeLimitMs: 2000, now: clock.now, sleep: clock.sleep, isHeld },
        ),
      ),
  };
}

test('#getShrinkTargetMib leaves the guest a step more available than its grow mark', () => {
  const ctx = setupTest();

  expect(
    ctx.getTarget({
      pluggedMib: 1024,
      requestedMib: 1024,
      totalMib: 1536,
      availableMib: 936,
    }),
  ).toBe(496);
});

test('#getShrinkTargetMib never goes below 0', () => {
  const ctx = setupTest();

  expect(
    ctx.getTarget({ pluggedMib: 512, requestedMib: 512, totalMib: 1024, availableMib: 1000 }),
  ).toBe(0);
});

test('#getShrinkTargetMib keeps 15 % of a large guest free, in whole blocks', () => {
  const ctx = setupTest();

  expect(
    ctx.getTarget({ pluggedMib: 512, requestedMib: 512, totalMib: 1024, availableMib: 401 }),
  ).toBe(524);
});

test('#getShrinkTargetMib counts the swap that the guest still holds as used', () => {
  const ctx = setupTest();

  expect(
    ctx.getTarget({
      pluggedMib: 1024,
      requestedMib: 1024,
      totalMib: 1536,
      availableMib: 936,
      swapOutMib: 300,
      swapInMib: 100,
    }),
  ).toBe(732);
});

test('#getShrinkTargetMib counts no swap for a guest that has read back all it wrote', () => {
  const ctx = setupTest();

  expect(
    ctx.getTarget({
      pluggedMib: 1024,
      requestedMib: 1024,
      totalMib: 1536,
      availableMib: 936,
      swapOutMib: 100,
      swapInMib: 300,
    }),
  ).toBe(496);
});

test('#getShrinkTargetMib counts no swap for a guest that sends no swap-out count', () => {
  const ctx = setupTest();

  expect(
    ctx.getTarget({
      pluggedMib: 1024,
      requestedMib: 1024,
      totalMib: 1536,
      availableMib: 936,
      swapInMib: 100,
    }),
  ).toBe(496);
});

test('#shrinkGuest waits until the guest gets to the target', async () => {
  const clock = createFakeClock();

  const stub = buildStubElasticGuest({
    baseMib: 512,
    usedMib: 600,
    regionMib: 1024,
    pluggedMib: 1024,
    requestedMib: 1024,
    stepMib: 200,
  });

  const shrunk = await awaitWithClock(
    clock,
    shrinkGuest(
      stub.vm,
      { vmm: 'firecracker', vmId: 'v_dev' },
      {
        timeLimitMs: 2000,
        now: clock.now,
        sleep: clock.sleep,
      },
    ),
  );

  expect(shrunk.pluggedMib).toBe(496);
  expect(stub.requests).toStrictEqual([496]);
  expect(clock.now()).toBe(300);
});

test('#shrinkGuest asks an unplug that stops partway back to what it reached', async () => {
  const clock = createFakeClock();

  const stub = buildStubElasticGuest({
    baseMib: 512,
    usedMib: 600,
    regionMib: 1024,
    pluggedMib: 1024,
    requestedMib: 1024,
    stepMib: 200,
    floorMib: 768,
  });

  const shrunk = await awaitWithClock(
    clock,
    shrinkGuest(
      stub.vm,
      { vmm: 'firecracker', vmId: 'v_dev' },
      {
        timeLimitMs: 2000,
        now: clock.now,
        sleep: clock.sleep,
      },
    ),
  );

  expect(shrunk.pluggedMib).toBe(768);
  expect(stub.requests).toStrictEqual([496, 768]);
  expect(clock.now()).toBe(700);
});

test('#shrinkGuest ends a slow unplug at the time limit with what the guest holds then', async () => {
  const clock = createFakeClock();

  const stub = buildStubElasticGuest({
    baseMib: 512,
    usedMib: 600,
    regionMib: 1024,
    pluggedMib: 1024,
    requestedMib: 1024,
    stepMib: 16,
  });

  const shrunk = await awaitWithClock(
    clock,
    shrinkGuest(
      stub.vm,
      { vmm: 'firecracker', vmId: 'v_dev' },
      {
        timeLimitMs: 2000,
        now: clock.now,
        sleep: clock.sleep,
      },
    ),
  );

  expect(shrunk.pluggedMib).toBe(704);
  expect(clock.now()).toBe(2000);
  expect(stub.requests).toStrictEqual([496, 704]);
});

test('#shrinkGuest asks nothing of a guest with nothing to spare', async () => {
  const stub = buildStubElasticGuest({
    baseMib: 512,
    usedMib: 600,
    regionMib: 1024,
    pluggedMib: 300,
    requestedMib: 300,
    stepMib: 200,
  });

  const shrunk = await shrinkGuest(
    stub.vm,
    { vmm: 'firecracker', vmId: 'v_dev' },
    {
      timeLimitMs: 2000,
    },
  );

  expect(shrunk.pluggedMib).toBe(300);
  expect(stub.requests).toStrictEqual([]);
});

test('#shrinkGuest counts a plug under way at its request', async () => {
  const stub = buildStubElasticGuest({
    baseMib: 512,
    usedMib: 600,
    regionMib: 1024,
    pluggedMib: 300,
    requestedMib: 556,
    stepMib: 200,
  });

  const shrunk = await shrinkGuest(
    stub.vm,
    { vmm: 'firecracker', vmId: 'v_dev' },
    {
      timeLimitMs: 2000,
    },
  );

  expect(shrunk.pluggedMib).toBe(556);
  expect(stub.requests).toStrictEqual([]);
});

test('#shrinkGuest reports the most the guest held, when a plug moves after its first read', async () => {
  const clock = createFakeClock();
  const guests = buildStubGuestMemory();
  const handle = { vmm: 'firecracker', vmId: 'v_dev' } as const;

  guests.addGuest(handle, {
    pluggedMib: 64,
    requestedMib: 256,
    usedMib: 100,
    unplugFloorMib: 128,
    pluggedOnReads: [64, 256],
  });

  const shrunk = await awaitWithClock(
    clock,
    shrinkGuest(guests.hotplug, handle, {
      timeLimitMs: 2000,
      now: clock.now,
      sleep: clock.sleep,
    }),
  );

  expect(shrunk).toStrictEqual({
    before: { pluggedMib: 64, requestedMib: 256, totalMib: 576, availableMib: 476, swapInMib: 0 },
    reachedMib: 256,
    pluggedMib: 128,
  });
});

test('#shrinkGuest asks nothing of a guest that is held', async () => {
  const ctx = setupTest();

  const shrunk = await ctx.shrink(() => true);

  expect(shrunk.pluggedMib).toBe(1024);
  expect(ctx.stub.requests).toStrictEqual([]);
});

test('#shrinkGuest stops an unplug at what the guest holds when the guest becomes held', async () => {
  const ctx = setupTest();

  const shrunk = await ctx.shrink((memory) => memory.pluggedMib < 1024);

  expect(shrunk.pluggedMib).toBe(824);
  expect(ctx.stub.requests).toStrictEqual([496, 824]);
});

test('#shrinkGuest stops an unplug that is under way on a guest that is held', async () => {
  const ctx = setupTest({ pluggedMib: 900, requestedMib: 496, floorMib: 900 });

  const shrunk = await ctx.shrink(() => true);

  expect(shrunk.pluggedMib).toBe(900);
  expect(ctx.stub.requests).toStrictEqual([900]);
});
