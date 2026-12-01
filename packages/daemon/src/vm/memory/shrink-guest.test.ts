import { expect, test } from 'bun:test';
import { awaitWithClock } from '@impz/shared/test-utils/await-with-clock';
import { createFakeClock } from '@zgeoff/testing/clock';
import { buildStubElasticGuest } from '../../test-utils/vm/build-stub-elastic-guest';
import { buildStubGuestMemory } from '../../test-utils/vm/build-stub-guest-memory';
import { getShrinkTargetMib, shrinkGuest } from './shrink-guest';

test('#findShrinkTargetMib leaves the guest a step more available than its grow mark', () => {
  expect(
    getShrinkTargetMib({
      pluggedMib: 1024,
      requestedMib: 1024,
      totalMib: 1536,
      availableMib: 936,
    }),
  ).toBe(496);
});

test('#findShrinkTargetMib never goes below 0', () => {
  expect(
    getShrinkTargetMib({ pluggedMib: 512, requestedMib: 512, totalMib: 1024, availableMib: 1000 }),
  ).toBe(0);
});

test('#findShrinkTargetMib keeps 15 % of a large guest free, in whole blocks', () => {
  expect(
    getShrinkTargetMib({ pluggedMib: 512, requestedMib: 512, totalMib: 1024, availableMib: 401 }),
  ).toBe(524);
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
    before: { pluggedMib: 64, requestedMib: 256, totalMib: 576, availableMib: 476 },
    reachedMib: 256,
    pluggedMib: 128,
  });
});
