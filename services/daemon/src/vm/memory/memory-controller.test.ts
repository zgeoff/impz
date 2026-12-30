import { expect, mock, test } from 'bun:test';
import { createPoolCommitments } from '../../core/host-memory/create-pool-commitments';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { buildMockElasticImp } from '../../test-utils/vm/build-mock-elastic-imp';
import { buildStubGuestMemory } from '../../test-utils/vm/build-stub-guest-memory';
import { createMemoryController } from './memory-controller';
import type { ElasticImp, MemoryControllerDeps } from './memory-controller';
import { createSwapActivity } from './swap-activity';

interface SwapImpOptions {
  readonly maxMemoryMib: number;
  readonly pluggedMib?: number;
}

function setupTest() {
  const clock = { now: 0 };
  const guests = buildStubGuestMemory();
  const imps: ElasticImp[] = [];
  const limits: string[] = [];
  const grows: { id: string; mib: number }[] = [];
  const releases: string[] = [];
  const logs = captureImpdLogs();

  const plugged = new Map<string, number>();

  const deps: Omit<MemoryControllerDeps, 'readRamMib'> = {
    listElastic: () => Promise.resolve(imps),
    hotplug: guests.hotplug,
    isLocked: () => false,
    isBusy: () => false,
    tryWhileRunning: async (_id, action) => {
      await action();

      return true;
    },
    admitGrow: (request) => {
      grows.push({ id: request.id, mib: request.mib });

      return Promise.resolve(true);
    },
    releaseGrow: (id) => {
      releases.push(id);
    },
    limit: {
      setGuestMib: (id, guestMib) => {
        limits.push(`${id} ${String(guestMib)}`);
      },
    },
    setPluggedMib: (id, mib) => {
      if (mib === null) {
        plugged.delete(id);
      } else {
        plugged.set(id, mib);
      }
    },
    shrinkAfterMs: 60_000,
    swapInMibPerS: 0.25,
    swapActivity: createSwapActivity(60_000),
    now: () => clock.now,
    sleep: () => Promise.resolve(),
  };

  const advance = (durationMs: number) => {
    clock.now += durationMs;
  };

  // an elastic imp that is not low on memory and swaps in the MiB the test sets in each tick
  const setupSwapImp = (options: Readonly<SwapImpOptions>) => {
    const imp = buildMockElasticImp({
      id: 'dev',
      name: 'dev',
      memoryMib: 512,
      maxMemoryMib: options.maxMemoryMib,
      agentVersion: '0.17.0',
    });

    imps.push(imp);

    const pluggedMib = options.pluggedMib ?? 0;

    // 300 MiB used leaves 212 MiB of 512 free, above the grow mark of 128 MiB
    const guest = guests.addGuest(imp.handle, {
      pluggedMib,
      requestedMib: pluggedMib,
      usedMib: 300,
      swap: { inMib: 0 },
    });

    const controller = createMemoryController({
      ...deps,
      readRamMib: () => Promise.resolve(400),
    });

    // one second a tick, with the test's move of the guest's swap figures made in each
    const tickWith = async (move: () => void, ticks: number) => {
      for (let tick = 0; tick < ticks; tick += 1) {
        advance(1000);
        move();

        await controller.runTick();
      }
    };

    const tickSwapping = (swapInMib: number, ticks: number) =>
      tickWith(() => {
        guest.swap = { inMib: (guest.swap?.inMib ?? 0) + swapInMib };
      }, ticks);

    // one tick that begins the spare time, then a trickle of swap-in far below what grows a guest
    // 30 s later, then a tick after the given time
    const tickAfterTrickle = async (afterMs: number) => {
      await controller.runTick();

      advance(30_000);

      guest.swap = { inMib: 0.2 };

      await controller.runTick();

      advance(afterMs);

      await controller.runTick();
    };

    return { guest, controller, tickSwapping, tickWith, tickAfterTrickle };
  };

  // a guest on the pool that is low on memory, and a record of what the controller told the pool
  const setupPoolGrow = () => {
    const imp = buildMockElasticImp({
      id: 'dev',
      name: 'dev',
      memoryMib: 512,
      maxMemoryMib: 1536,
      agentVersion: '0.17.0',
    });

    imps.push({ ...imp, isOnPool: true });

    const guest = guests.addGuest(imp.handle, { usedMib: 500 });
    const calls: string[] = [];
    const requests: unknown[] = [];

    const controllerDeps: MemoryControllerDeps = {
      ...deps,
      readRamMib: () => Promise.resolve(400),
      admitGrow: (request) => {
        requests.push(request);

        return Promise.resolve(true);
      },
      keepGrow: (id) => {
        calls.push(`keep ${id}`);
      },
      releaseGrow: (id) => {
        calls.push(`release ${id}`);
      },
    };

    return { guest, calls, requests, controllerDeps, imp };
  };

  return {
    deps,
    setupPoolGrow,
    setupSwapImp,
    guests,
    imps,
    limits,
    grows,
    releases,
    logs,
    plugged,
    advance,
  };
}

test('it grows a guest low on memory by a step, its limit raised before the plug', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);
  ctx.guests.addGuest(imp.handle, { usedMib: 490 });

  const admitGrow = mock(ctx.deps.admitGrow);

  const controller = createMemoryController({
    ...ctx.deps,
    admitGrow,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  expect(admitGrow).toHaveBeenCalledExactlyOnceWith({
    id: imp.id,
    vmId: imp.handle.vmId,
    name: imp.name,
    mib: 260,
  });

  expect(ctx.grows).toStrictEqual([{ id: 'dev', mib: 260 }]);
  expect(ctx.limits).toStrictEqual(['dev 512', 'dev 768']);
  expect(ctx.guests.requests).toStrictEqual([256]);
});

test('it records what a grown guest holds without growing it again', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  const guest = ctx.guests.addGuest(imp.handle, { usedMib: 490 });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();
  await controller.runTick();

  expect(guest.pluggedMib).toBe(256);
  expect(ctx.plugged.get('dev')).toBe(256);
  expect(ctx.grows).toHaveLength(1);
});

test('it grows a guest step by step to its max and no further', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1000,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  const guest = ctx.guests.addGuest(imp.handle, { usedMib: 2000, regionMib: 512 });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  for (let tick = 0; tick < 5; tick += 1) {
    await controller.runTick();
  }

  expect(ctx.guests.requests).toStrictEqual([256, 488]);
  expect(guest.pluggedMib).toBe(488);
});

test('it leaves a guest whose grow is refused at its size, and logs it once', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    name: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  const admitGrow = mock(() => Promise.resolve(false));

  ctx.imps.push(imp);
  ctx.guests.addGuest(imp.handle, { usedMib: 500 });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
    admitGrow,
  });

  await controller.runTick();
  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([]);
  expect(admitGrow).toHaveBeenCalledTimes(2);
  expect(ctx.limits).toStrictEqual(['dev 512']);

  expect(ctx.logs).toStrictEqual([
    'INFO impd.imps imp=dev memory low (12 MiB free), and the RAM budget has no room to grow it',
  ]);
});

test.each([
  [
    'predates elastic memory',
    '0.16.0',
    "INFO impd.imps imp=dev memory low, not grown: the imp's agent has no elastic memory, so its programs could not use a grow yet; stop and start the imp to update it",
  ],
  [
    'impd has no record of',
    undefined,
    "INFO impd.imps imp=dev memory low, not grown: impd has no record of the imp's agent version, so it takes it to have no elastic memory, so its programs could not use a grow; stop and start the imp to record it",
  ],
])(
  'it never grows a guest whose agent %s, and logs why once',
  async (_label, agentVersion, line) => {
    const ctx = setupTest();

    const imp = buildMockElasticImp({
      id: 'dev',
      name: 'dev',
      memoryMib: 512,
      maxMemoryMib: 1536,
      agentVersion,
    });

    ctx.imps.push(imp);
    ctx.guests.addGuest(imp.handle, { usedMib: 490 });

    const controller = createMemoryController({
      ...ctx.deps,
      readRamMib: () => Promise.resolve(400),
    });

    await controller.runTick();
    await controller.runTick();

    expect(ctx.grows).toStrictEqual([]);
    expect(ctx.guests.requests).toStrictEqual([]);
    expect(ctx.logs).toStrictEqual([line]);
  },
);

test('it waits for a plug under way and never asks twice', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);
  ctx.guests.addGuest(imp.handle, { usedMib: 500, isSlow: true });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();
  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([256]);
});

test('it grows a guest once while its balloon statistics still show it from before the grow', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  ctx.guests.addGuest(imp.handle, {
    usedMib: 490,
    staleStats: { totalMib: 512, availableMib: 22 },
  });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  ctx.advance(500);

  await controller.runTick();

  ctx.advance(500);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([256]);
});

test('it waits for balloon statistics that count only part of a grow', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  const guest = ctx.guests.addGuest(imp.handle, {
    usedMib: 490,
    staleStats: { totalMib: 512, availableMib: 22 },
  });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  guest.staleStats = { totalMib: 640, availableMib: 22 };

  ctx.advance(500);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([256]);
});

test('it grows a guest again once its balloon statistics count the grow and it is still low', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  const guest = ctx.guests.addGuest(imp.handle, {
    usedMib: 490,
    staleStats: { totalMib: 512, availableMib: 22 },
  });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  guest.usedMib = 740;
  guest.staleStats = null;

  ctx.advance(500);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([256, 512]);
});

test('it grows a guest again once its balloon statistics miss a landed grow for 3 s', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  ctx.guests.addGuest(imp.handle, {
    usedMib: 490,
    staleStats: { totalMib: 512, availableMib: 22 },
  });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  ctx.advance(500);

  await controller.runTick();

  ctx.advance(2999);

  await controller.runTick();

  ctx.advance(1);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([256, 512]);
});

test('it holds the next grow while its balloon statistics miss a landed grow for less than 3 s', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  ctx.guests.addGuest(imp.handle, {
    usedMib: 490,
    staleStats: { totalMib: 512, availableMib: 22 },
  });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  ctx.advance(500);

  await controller.runTick();

  ctx.advance(2999);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([256]);
});

test('it holds the next grow for 3 s from when a slow plug lands, not from when it was asked', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  const guest = ctx.guests.addGuest(imp.handle, {
    usedMib: 490,
    isSlow: true,
    staleStats: { totalMib: 512, availableMib: 22 },
  });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  ctx.advance(500);

  await controller.runTick();

  guest.isSlow = false;

  ctx.advance(1000);

  await controller.runTick();

  ctx.advance(2999);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([256]);
});

test('it holds the next grow for 3 s from when the plug lands, not from a slow admission', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  ctx.guests.addGuest(imp.handle, {
    usedMib: 490,
    staleStats: { totalMib: 512, availableMib: 22 },
  });

  const controller = createMemoryController({
    ...ctx.deps,
    admitGrow: () => {
      ctx.advance(3000);

      return Promise.resolve(true);
    },
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  ctx.advance(500);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([256]);
});

test('it counts a grow after a missed one on top of it', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  const guest = ctx.guests.addGuest(imp.handle, {
    usedMib: 490,
    staleStats: { totalMib: 512, availableMib: 22 },
  });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  ctx.advance(500);

  await controller.runTick();

  ctx.advance(3000);

  await controller.runTick();

  guest.staleStats = { totalMib: 768, availableMib: 22 };

  ctx.advance(500);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([256, 512]);
});

test('it keeps a guest that could give back a step for less than a minute', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);
  ctx.guests.addGuest(imp.handle, { pluggedMib: 1024, requestedMib: 1024, usedMib: 600 });

  const ram = { mib: 1400 };

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(ram.mib),
  });

  await controller.runTick();

  ctx.advance(59_999);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([]);
});

test('it shrinks a guest that could give back a step for a minute', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    name: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);
  ctx.guests.addGuest(imp.handle, { pluggedMib: 1024, requestedMib: 1024, usedMib: 600 });

  const ram = { mib: 1400 };

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(ram.mib),
  });

  await controller.runTick();

  ctx.advance(60_000);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([496]);
  expect(ctx.logs).toStrictEqual(['INFO impd.imps imp=dev memory to spare, shrinking to 1008 MiB']);
});

test('it shrinks a guest that could give back a step for the delay impd is set to', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);
  ctx.guests.addGuest(imp.handle, { pluggedMib: 1024, requestedMib: 1024, usedMib: 600 });

  const controller = createMemoryController({
    ...ctx.deps,
    shrinkAfterMs: 10_000,
    readRamMib: () => Promise.resolve(1400),
  });

  await controller.runTick();

  ctx.advance(9999);

  await controller.runTick();

  const early = [...ctx.guests.requests];

  ctx.advance(1);

  await controller.runTick();

  expect(early).toStrictEqual([]);
  expect(ctx.guests.requests).toStrictEqual([496]);
});

test('it keeps the limit of a shrunk guest until its RSS falls', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  const guest = ctx.guests.addGuest(imp.handle, {
    pluggedMib: 1024,
    requestedMib: 1024,
    usedMib: 600,
  });

  const ram = { mib: 1400 };

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(ram.mib),
  });

  await controller.runTick();

  ctx.advance(60_000);

  await controller.runTick();
  await controller.runTick();

  expect(guest.pluggedMib).toBe(496);
  expect(ctx.limits).toStrictEqual(['dev 1536']);
});

test('it lowers the limit of a shrunk guest once its RSS falls', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);
  ctx.guests.addGuest(imp.handle, { pluggedMib: 1024, requestedMib: 1024, usedMib: 600 });

  const ram = { mib: 1400 };

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(ram.mib),
  });

  await controller.runTick();

  ctx.advance(60_000);

  await controller.runTick();
  await controller.runTick();

  ram.mib = 800;

  await controller.runTick();

  expect(ctx.limits).toStrictEqual(['dev 1536', 'dev 1008']);
});

test('it counts what the guest holds once an unplug stops partway', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  ctx.guests.addGuest(imp.handle, {
    pluggedMib: 1024,
    requestedMib: 1024,
    usedMib: 600,
    unplugFloorMib: 768,
  });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(100),
  });

  await controller.runTick();

  ctx.advance(60_000);

  await controller.runTick();
  await controller.runTick();

  expect(ctx.plugged.get('dev')).toBe(768);
});

test('it asks an unplug that stops partway back to what the guest holds, and logs it', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    name: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  const guest = ctx.guests.addGuest(imp.handle, {
    pluggedMib: 1024,
    requestedMib: 1024,
    usedMib: 600,
    unplugFloorMib: 768,
  });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(100),
  });

  await controller.runTick();

  ctx.advance(60_000);

  await controller.runTick();
  await controller.runTick();

  ctx.advance(2000);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([496, 768]);
  expect(guest.requestedMib).toBe(768);

  expect(ctx.logs.at(-1)).toBe(
    'WARNING impd.imps imp=dev the guest could not unplug below 1280 MiB',
  );
});

test('it sets the limit to what the guest holds after an unplug stops partway', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  ctx.guests.addGuest(imp.handle, {
    pluggedMib: 1024,
    requestedMib: 1024,
    usedMib: 600,
    unplugFloorMib: 768,
  });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(100),
  });

  await controller.runTick();

  ctx.advance(60_000);

  await controller.runTick();
  await controller.runTick();

  ctx.advance(2000);

  await controller.runTick();
  await controller.runTick();

  expect(ctx.limits.at(-1)).toBe('dev 1280');
});

test('it starts no new shrink before the back-off of a stopped unplug ends', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  ctx.guests.addGuest(imp.handle, {
    pluggedMib: 1024,
    requestedMib: 1024,
    usedMib: 600,
    unplugFloorMib: 768,
  });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(100),
  });

  await controller.runTick();

  ctx.advance(60_000);

  await controller.runTick();
  await controller.runTick();

  ctx.advance(2000);

  await controller.runTick();
  await controller.runTick();

  ctx.advance(59_000);

  await controller.runTick();
  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([496, 768]);
});

test('it leaves a locked imp alone', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);
  ctx.guests.addGuest(imp.handle, { usedMib: 500 });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
    isLocked: () => true,
    tryWhileRunning: () => Promise.resolve(false),
  });

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([]);
  expect(ctx.limits).toStrictEqual([]);
});

test('it sets the limit of an adopted VM to what its guest holds', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);
  ctx.guests.addGuest(imp.handle, { pluggedMib: 512, requestedMib: 512, usedMib: 600 });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  expect(ctx.limits).toStrictEqual(['dev 1024']);
  expect(ctx.plugged.get('dev')).toBe(512);
});

test('it forgets what an imp held once the imp no longer runs', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);
  ctx.guests.addGuest(imp.handle, { pluggedMib: 512, requestedMib: 512, usedMib: 600 });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  ctx.imps.length = 0;

  await controller.runTick();

  expect(ctx.plugged.has('dev')).toBeFalse();
});

test('it reclaims from idle guests only, and counts what they gave back', async () => {
  const ctx = setupTest();

  const idle = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  const busy = buildMockElasticImp({
    id: 'busy',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  const asker = buildMockElasticImp({
    id: 'asker',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(idle, busy, asker);

  const idleGuest = ctx.guests.addGuest(idle.handle, {
    pluggedMib: 1024,
    requestedMib: 1024,
    usedMib: 600,
  });

  ctx.guests.addGuest(busy.handle, { pluggedMib: 1024, requestedMib: 1024, usedMib: 600 });
  ctx.guests.addGuest(asker.handle, { pluggedMib: 1024, requestedMib: 1024, usedMib: 600 });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
    isBusy: (id) => id === 'busy',
  });

  const freed = await controller.tryUnplug(['dev', 'busy']);

  expect(freed).toBe(1024 - 496);
  expect(idleGuest.pluggedMib).toBe(496);
  expect(ctx.guests.requests).toStrictEqual([496]);
  expect(ctx.plugged.get('dev')).toBe(496);
});

test('it counts no part of a plug that a reclaim stopped in the grow after it', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  const guest = ctx.guests.addGuest(imp.handle, { usedMib: 490, isSlow: true });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
    sleep: (durationMs) => {
      ctx.advance(durationMs);

      return Promise.resolve();
    },
  });

  await controller.runTick();

  guest.pluggedMib = 128;
  guest.usedMib = 100;

  await controller.tryUnplug(['dev']);

  guest.isSlow = false;
  guest.usedMib = 600;

  ctx.advance(500);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([256, 0, 128, 384]);
});

test('it counts what a reclaim unplugs from a plug that moves after its first read, and lowers the limit', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  const guest = ctx.guests.addGuest(imp.handle, {
    pluggedMib: 64,
    requestedMib: 256,
    usedMib: 100,
    unplugFloorMib: 128,
    isSlow: true,
  });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
    sleep: (durationMs) => {
      ctx.advance(durationMs);

      return Promise.resolve();
    },
  });

  await controller.runTick();

  guest.isSlow = false;
  guest.pluggedOnReads = [64, 256];

  const freed = await controller.tryUnplug(['dev']);

  await controller.runTick();

  expect(freed).toBe(256 - 128);
  expect(ctx.limits).toStrictEqual(['dev 768', 'dev 640']);
});

test('it shrinks a large guest to leave 15 % of it free', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 1024,
    maxMemoryMib: 4096,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  ctx.guests.addGuest(imp.handle, {
    baseMib: 1024,
    pluggedMib: 2048,
    requestedMib: 2048,
    usedMib: 2000,
    regionMib: 3072,
  });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  ctx.advance(60_000);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([1632]);
});

test('it never grows a large guest back on the ticks after it shrinks', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 1024,
    maxMemoryMib: 4096,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  const guest = ctx.guests.addGuest(imp.handle, {
    baseMib: 1024,
    pluggedMib: 2048,
    requestedMib: 2048,
    usedMib: 2000,
    regionMib: 3072,
  });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  ctx.advance(60_000);

  await controller.runTick();

  for (let tick = 0; tick < 5; tick += 1) {
    ctx.advance(500);

    await controller.runTick();
  }

  expect(guest.pluggedMib).toBe(1632);
  expect(ctx.grows).toStrictEqual([]);
  expect(ctx.guests.requests).toStrictEqual([1632]);
});

test('it asks a plug that never finishes back, and logs it', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    name: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  const guest = ctx.guests.addGuest(imp.handle, { usedMib: 500, isSlow: true });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();
  await controller.runTick();

  ctx.advance(2000);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([256, 0]);
  expect(guest.requestedMib).toBe(0);
  expect(ctx.logs.at(-1)).toBe('WARNING impd.imps imp=dev the guest could not plug past 512 MiB');
});

test('it lowers the limit again after a plug that never finishes', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);
  ctx.guests.addGuest(imp.handle, { usedMib: 500, isSlow: true });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();
  await controller.runTick();

  ctx.advance(2000);

  await controller.runTick();
  await controller.runTick();

  expect(ctx.limits).toStrictEqual(['dev 512', 'dev 768', 'dev 512']);
});

test('it asks for no grow before the back-off of a plug that never finished ends', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);
  ctx.guests.addGuest(imp.handle, { usedMib: 500, isSlow: true });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();
  await controller.runTick();

  ctx.advance(2000);

  await controller.runTick();
  await controller.runTick();

  ctx.advance(59_000);

  await controller.runTick();

  expect(ctx.grows).toHaveLength(1);
});

test('it logs a second plug that never finishes no more', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);
  ctx.guests.addGuest(imp.handle, { usedMib: 500, isSlow: true });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();
  await controller.runTick();

  ctx.advance(2000);

  await controller.runTick();
  await controller.runTick();

  ctx.advance(60_000);

  await controller.runTick();
  await controller.runTick();

  ctx.advance(2000);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([256, 0, 256, 0]);
  expect(ctx.logs.filter((line) => line.includes('could not plug'))).toHaveLength(1);
});

test('it counts no part of a plug that never finished in the grow after it', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  const guest = ctx.guests.addGuest(imp.handle, { usedMib: 500, isSlow: true });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();
  await controller.runTick();

  ctx.advance(2000);

  await controller.runTick();
  await controller.runTick();

  guest.isSlow = false;

  ctx.advance(60_000);

  await controller.runTick();

  guest.usedMib = 750;

  ctx.advance(500);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([256, 0, 256, 512]);
});

test('it plugs nothing for a grow that a sleep overtakes, and gives its reservation back', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);
  ctx.guests.addGuest(imp.handle, { usedMib: 500 });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
    tryWhileRunning: () => Promise.resolve(false),
  });

  await controller.runTick();

  expect(ctx.grows).toHaveLength(1);
  expect(ctx.releases).toStrictEqual([imp.handle.vmId]);
  expect(ctx.guests.requests).toStrictEqual([]);
  expect(ctx.limits).toStrictEqual(['dev 512']);
});

test('it keeps the reservation of a plug that Firecracker applied but never answered', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);
  ctx.guests.addGuest(imp.handle, { usedMib: 490, isAnswerLost: true });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([256]);
  expect(ctx.releases).toStrictEqual([]);

  expect(ctx.logs).toStrictEqual([
    `INFO impd.imps imp=${imp.name} memory low (22 of 512 MiB free), grew to 768 MiB`,
  ]);
});

test('it grows a guest once after a plug that Firecracker applied but never answered', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  ctx.guests.addGuest(imp.handle, {
    usedMib: 490,
    isAnswerLost: true,
    staleStats: { totalMib: 512, availableMib: 22 },
  });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  ctx.advance(500);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([256]);
});

test('it grows a guest once after a lost plug answer when the guest cannot be read back', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  ctx.guests.addGuest(imp.handle, {
    usedMib: 490,
    isAnswerLost: true,
    lostReadsAfterRequest: 1,
    staleStats: { totalMib: 512, availableMib: 22 },
  });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  ctx.advance(500);

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([256]);
  expect(ctx.releases).toStrictEqual([]);
});

test('it gives back the reservation and the limit of a plug that Firecracker refused', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);
  ctx.guests.addGuest(imp.handle, { usedMib: 490, regionMib: 128 });

  const controller = createMemoryController({
    ...ctx.deps,
    readRamMib: () => Promise.resolve(400),
  });

  await controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([]);
  expect(ctx.releases).toStrictEqual([imp.handle.vmId]);
  expect(ctx.limits).toStrictEqual(['dev 512', 'dev 768', 'dev 512']);
});

test('it restores the memory limit after an ambiguous plug before a snapshot may lift it', async () => {
  const ctx = setupTest();

  const imp = buildMockElasticImp({
    id: 'dev',
    memoryMib: 512,
    maxMemoryMib: 1536,
    agentVersion: '0.17.0',
  });

  ctx.imps.push(imp);

  const guest = ctx.guests.addGuest(imp.handle, { usedMib: 490 });
  const hotplug = ctx.deps.hotplug;
  let loseReadback = false;
  let isHeld = false;
  const reading = Promise.withResolvers<void>();
  const ram = Promise.withResolvers<number>();

  const tryWhileRunning: MemoryControllerDeps['tryWhileRunning'] = async (_id, action, vmID) => {
    if (isHeld || vmID !== imp.handle.vmId) {
      return false;
    }

    isHeld = true;

    try {
      await action();

      return true;
    } finally {
      isHeld = false;
    }
  };

  const liftLimit = () =>
    tryWhileRunning(
      imp.id,
      () => {
        ctx.limits.push('dev max');

        return Promise.resolve();
      },
      imp.handle.vmId,
    );

  const controller = createMemoryController({
    ...ctx.deps,
    tryWhileRunning,
    readRamMib: () => {
      reading.resolve();

      return ram.promise;
    },
    hotplug: {
      ...hotplug,
      readGuestMemory: (handle) => {
        if (loseReadback) {
          loseReadback = false;

          return Promise.reject(new Error('readback lost'));
        }

        return hotplug.readGuestMemory(handle);
      },
      requestPluggedMib: () => {
        loseReadback = true;
        guest.usedMib = 200;

        return Promise.reject(new Error('reply lost before plug'));
      },
    },
  });

  await controller.runTick();

  const repairing = controller.runTick();

  await reading.promise;

  const liftedDuringRead = await liftLimit();

  ram.resolve(400);

  await repairing;
  await liftLimit();

  expect({ liftedDuringRead, limits: ctx.limits }).toStrictEqual({
    liftedDuringRead: false,
    limits: ['dev 512', 'dev 768', 'dev 512', 'dev max'],
  });
});

test('it grows a guest that swaps in steadily, step by step to its max, while its memory is not low', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 1024 });

  await swap.tickSwapping(2, 60);

  expect(ctx.guests.requests).toStrictEqual([256, 512]);
  expect(ctx.grows).toHaveLength(2);

  expect(ctx.logs).toStrictEqual([
    'INFO impd.imps imp=dev guest swapping in 2.0 MiB/s (212 of 512 MiB free), grew to 768 MiB',
    'INFO impd.imps imp=dev guest swapping in 2.0 MiB/s (468 of 768 MiB free), grew to 1024 MiB',
  ]);
});

test('it grows no guest before a whole window of swapping has passed', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 2048 });

  await swap.tickSwapping(2, 20);

  expect(ctx.guests.requests).toStrictEqual([]);
});

test('it grows a guest once a whole window of swapping has passed', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 2048 });

  await swap.tickSwapping(2, 21);

  expect(ctx.guests.requests).toStrictEqual([256]);
});

test('it grows a guest no second time before another whole window of swapping has passed', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 2048 });

  await swap.tickSwapping(2, 41);

  expect(ctx.guests.requests).toStrictEqual([256]);
});

test('it grows a guest a second time once another whole window of swapping has passed', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 2048 });

  await swap.tickSwapping(2, 42);

  expect(ctx.guests.requests).toStrictEqual([256, 512]);
});

test('it stops growing a guest once its swapping stops', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 2048 });

  await swap.tickSwapping(2, 22);
  await swap.tickSwapping(0, 60);

  expect(ctx.guests.requests).toStrictEqual([256]);
});

test('it grows no guest that swaps in less than the setting allows', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 2048 });

  await swap.tickSwapping(0.2, 60);

  expect(ctx.guests.requests).toStrictEqual([]);
});

test('it grows no guest for one burst of swap-in', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 2048 });

  await swap.tickSwapping(0, 1);
  await swap.tickSwapping(3, 1);
  await swap.tickSwapping(0, 60);

  expect(ctx.guests.requests).toStrictEqual([]);
});

test('it grows no guest on swapping when the setting is 0', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 2048 });

  const controller = createMemoryController({
    ...ctx.deps,
    swapInMibPerS: 0,
    readRamMib: () => Promise.resolve(400),
  });

  for (let tick = 0; tick < 60; tick += 1) {
    ctx.advance(1000);

    swap.guest.swap = { inMib: tick * 5 };

    await controller.runTick();
  }

  expect(ctx.guests.requests).toStrictEqual([]);
});

test('it grows a guest whose statistics carry major faults and no swap-in, and says so', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 2048 });

  swap.guest.swap = { majorFaults: 0 };

  // 512 faults of 4 KiB a second is 2 MiB/s
  await swap.tickWith(() => {
    swap.guest.swap = { majorFaults: (swap.guest.swap?.majorFaults ?? 0) + 512 };
  }, 21);

  expect(ctx.guests.requests).toStrictEqual([256]);

  expect(ctx.logs).toStrictEqual([
    'INFO impd.imps imp=dev no swap-in count from the guest, reading its major faults',
    'INFO impd.imps imp=dev guest major faulting 2.0 MiB/s (212 of 512 MiB free), grew to 768 MiB',
  ]);
});

test('it grows no guest whose statistics carry neither swap-in nor major faults, and says so', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 2048 });

  swap.guest.swap = null;

  await swap.tickWith(() => {
    swap.guest.swap = null;
  }, 60);

  expect(ctx.guests.requests).toStrictEqual([]);

  expect(ctx.logs).toStrictEqual([
    'INFO impd.imps imp=dev no swap-in count or major faults from the guest, so no grow on swapping',
  ]);
});

test('it grows a guest low on memory that is also swapping for low memory, and names that reason', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 2048 });

  await swap.tickSwapping(2, 20);

  swap.guest.usedMib = 490;

  await swap.tickSwapping(2, 1);

  expect(ctx.guests.requests).toStrictEqual([256]);

  expect(ctx.logs).toStrictEqual([
    'INFO impd.imps imp=dev memory low (22 of 512 MiB free), grew to 768 MiB',
  ]);
});

test('it respects the RAM budget when it grows a guest on swapping', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 2048 });
  const admitGrow = mock(() => Promise.resolve(false));

  const controller = createMemoryController({
    ...ctx.deps,
    admitGrow,
    readRamMib: () => Promise.resolve(400),
  });

  for (let tick = 0; tick < 30; tick += 1) {
    ctx.advance(1000);

    swap.guest.swap = { inMib: (tick + 1) * 2 };

    await controller.runTick();
  }

  expect(admitGrow).toHaveBeenCalledTimes(1);
  expect(ctx.guests.requests).toStrictEqual([]);

  expect(ctx.logs).toStrictEqual([
    'INFO impd.imps imp=dev guest swapping in 2.0 MiB/s (212 MiB free), and the RAM budget has no room to grow it',
  ]);
});

test('it does not grow a guest on swapping that happened before a plug that landed late', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 2048 });

  // the plug asked for at the 21st tick lands in 8 s, a step of 32 MiB at a time
  swap.guest.pluggedOnReads = [
    ...Array.from({ length: 21 }, () => 0),
    32,
    64,
    96,
    128,
    160,
    192,
    224,
    256,
  ];

  await swap.tickSwapping(2, 29);
  await swap.tickSwapping(0, 60);

  expect(ctx.guests.requests).toStrictEqual([256]);
});

test('it does not grow a guest on swapping counted before its counters dropped to zero', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 2048 });

  await swap.tickSwapping(2, 10);

  swap.guest.swap = { inMib: 0 };

  await swap.tickSwapping(0, 60);

  expect(ctx.guests.requests).toStrictEqual([]);
});

test('it keeps a guest that swapped in within the shrink delay', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 1536, pluggedMib: 1024 });

  swap.guest.usedMib = 600;

  await swap.tickAfterTrickle(59_000);

  expect(ctx.guests.requests).toStrictEqual([]);
});

test('it shrinks a guest once the shrink delay has passed since it swapped in', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 1536, pluggedMib: 1024 });

  swap.guest.usedMib = 600;

  await swap.tickAfterTrickle(60_000);

  expect(ctx.guests.requests).toStrictEqual([496]);
});

test('it shrinks a guest to leave room for the swap it still holds', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 1536, pluggedMib: 1024 });

  swap.guest.usedMib = 600;
  swap.guest.swap = { inMib: 100, outMib: 300 };

  await swap.controller.runTick();

  ctx.advance(60_000);

  await swap.controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([732]);
});

test('it takes no memory back from a guest that swapped in, when the governor reclaims idle imps', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 1536, pluggedMib: 1024 });

  swap.guest.usedMib = 600;

  await swap.controller.runTick();

  ctx.advance(1000);

  swap.guest.swap = { inMib: 0.25 };

  await swap.controller.runTick();

  const freed = await swap.controller.tryUnplug(['dev']);

  expect(freed).toBe(0);
  expect(ctx.guests.requests).toStrictEqual([]);
});

test('it takes no memory back, when the governor reclaims, from a guest whose swap-in it has not yet seen rise', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 1536, pluggedMib: 1024 });

  swap.guest.usedMib = 600;

  await swap.controller.runTick();

  swap.guest.swap = { inMib: 0.25 };

  const freed = await swap.controller.tryUnplug(['dev']);

  expect(freed).toBe(0);
  expect(ctx.guests.requests).toStrictEqual([]);
});

test('it stops an unplug at the size the guest holds when the guest starts to swap in', async () => {
  const ctx = setupTest();
  const swap = ctx.setupSwapImp({ maxMemoryMib: 1536, pluggedMib: 1024 });

  swap.guest.usedMib = 600;
  swap.guest.isSlow = true;
  swap.guest.requestedMib = 496;
  swap.guest.pluggedOnReads = [900, 900];

  await swap.controller.runTick();

  swap.guest.swap = { inMib: 0.25 };

  await swap.controller.runTick();

  expect(ctx.guests.requests).toStrictEqual([900]);
});

test('it asks to grow a pool guest with its base and the size it will have plugged', async () => {
  const ctx = setupTest();
  const pool = ctx.setupPoolGrow();
  const controller = createMemoryController(pool.controllerDeps);

  await controller.runTick();

  expect(pool.requests).toStrictEqual([
    {
      id: 'dev',
      vmId: pool.imp.handle.vmId,
      name: 'dev',
      mib: 260,
      pool: { baseMib: 512, toPluggedMib: 256 },
    },
  ]);

  expect(pool.calls).toStrictEqual([`keep ${pool.imp.handle.vmId}`]);
});

test('it ends only the old grow when its VM is replaced while it waits', async () => {
  const ctx = setupTest();
  const pool = ctx.setupPoolGrow();
  const replacement = buildMockElasticImp({ id: pool.imp.id });
  let current = pool.imp.handle.vmId;

  const controller = createMemoryController({
    ...pool.controllerDeps,
    admitGrow: () => {
      current = replacement.handle.vmId;

      return Promise.resolve(true);
    },
    tryWhileRunning: async (_id, task, vmID) => {
      if (current !== vmID) {
        return false;
      }

      await task();

      return true;
    },
  });

  await controller.runTick();

  expect({ requests: ctx.guests.requests, cleanup: pool.calls }).toStrictEqual({
    requests: [],
    cleanup: [`release ${pool.imp.handle.vmId}`],
  });
});

test('it keeps only the old grant when a replacement appears before the plug response', async () => {
  const ctx = setupTest();
  const pool = ctx.setupPoolGrow();
  const replacement = buildMockElasticImp({ id: pool.imp.id });
  const hotplug = pool.controllerDeps.hotplug;

  const controller = createMemoryController({
    ...pool.controllerDeps,
    hotplug: {
      ...hotplug,
      requestPluggedMib: async (handle, mib) => {
        await hotplug.requestPluggedMib(handle, mib);

        ctx.imps.splice(0, 1, replacement);
      },
    },
  });

  await controller.runTick();

  expect({ requests: ctx.guests.requests, cleanup: pool.calls }).toStrictEqual({
    requests: [256],
    cleanup: [`keep ${pool.imp.handle.vmId}`],
  });
});

test('it keeps the pool pages of a grow whose plug reply is lost and whose guest cannot be read', async () => {
  const ctx = setupTest();
  const pool = ctx.setupPoolGrow();

  pool.guest.isAnswerLost = true;
  pool.guest.lostReadsAfterRequest = 1;

  const controller = createMemoryController(pool.controllerDeps);

  await controller.runTick();

  expect(pool.calls).toStrictEqual([`keep ${pool.imp.handle.vmId}`]);
});

test('it gives back the pool pages of a grow whose plug never reached the guest', async () => {
  const ctx = setupTest();
  const pool = ctx.setupPoolGrow();

  // the guest refuses the size, so its requested size never moves
  pool.guest.regionMib = 0;

  const controller = createMemoryController(pool.controllerDeps);

  await controller.runTick();

  expect(pool.calls).toStrictEqual([`release ${pool.imp.handle.vmId}`]);
});

test('it backs a refused grow of a pool guest off, and logs each refusal once', async () => {
  const ctx = setupTest();
  const pool = ctx.setupPoolGrow();
  const admitGrow = mock(() => Promise.resolve(false));
  const controller = createMemoryController({ ...pool.controllerDeps, admitGrow });

  await controller.runTick();
  await controller.runTick();

  ctx.advance(10_000);

  await controller.runTick();

  const line =
    'INFO impd.imps imp=dev memory low (12 MiB free), and the huge page pool or the RAM budget has no room to grow it from 512 to 768 MiB';

  expect(admitGrow).toHaveBeenCalledTimes(2);
  expect(ctx.logs).toStrictEqual([line, line]);
});

test('it settles the pool charge of a plug that stalled at what the guest has plugged', async () => {
  const ctx = setupTest();
  const pool = ctx.setupPoolGrow();

  const commitments = createPoolCommitments({
    setMib: () => true,
    probeCapped: () => Promise.resolve(true),
  });

  commitments.write(pool.imp.handle.vmId, 512);

  const controller = createMemoryController({
    ...pool.controllerDeps,
    admitGrow: (request) =>
      Promise.resolve(commitments.grow(request.vmId, 512 + (request.pool?.toPluggedMib ?? 0))),
    raiseGrow: commitments.raiseGrow,
    keepGrow: commitments.keepGrow,
    releaseGrow: commitments.releaseGrow,
    pool: {
      isStale: commitments.isStale,
      beginReading: (vmID) => (request) => {
        commitments.settle(vmID, { ...request, heldMib: 0 });

        return Promise.resolve();
      },
    },
  });

  // the guest plugs half the step and no more
  pool.guest.pluggedOnReads = [0, 128, 128, 128];

  await controller.runTick();

  const granted = commitments.read(pool.imp.handle.vmId);

  await controller.runTick();

  ctx.advance(2000);

  // the stall asks for the plugged size, which the next tick settles at
  await controller.runTick();

  pool.guest.isSlow = true;

  await controller.runTick();

  expect({ granted, settled: commitments.read(pool.imp.handle.vmId) }).toStrictEqual({
    granted: 768,
    settled: 640,
  });
});

test('it releases an admitted pool grow when the memory limit fails before the plug', async () => {
  const ctx = setupTest();
  const pool = ctx.setupPoolGrow();

  const controller = createMemoryController({
    ...pool.controllerDeps,
    limit: {
      setGuestMib: (_id, mib) => {
        if (mib > 512) {
          throw new Error('cannot raise the limit');
        }
      },
    },
  });

  await controller.runTick();

  expect({ requests: ctx.guests.requests, actions: pool.calls }).toStrictEqual({
    requests: [],
    actions: [`release ${pool.imp.handle.vmId}`],
  });
});
