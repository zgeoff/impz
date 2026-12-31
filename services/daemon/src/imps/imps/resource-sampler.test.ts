import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitFor } from '@zgeoff/testing';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubHostResources } from '../../test-utils/vm/build-stub-host-resources';
import type { CpuStat } from '../../vm/backends/firecracker/cpu-cgroups';
import { UsageStartSchema } from '../../vm/backends/firecracker/group-record';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import { createResourceSampler } from './resource-sampler';

function setupTest() {
  const state: {
    now: number;
    cpu: CpuStat | null;
    ticks: number;
    net: { rxBytes: number; txBytes: number };
    memory: { ramMib: number | null; rssMib: number | null };
    memoryReads: number;
    holdNextMemoryRead: Promise<void> | null;
    threads: number[] | null;

    // whether the VM has a record to keep its start in
    hasRecord: boolean;
  } = {
    now: 0,
    cpu: { usageUsec: 0, throttledUsec: 0 },
    ticks: 0,
    net: { rxBytes: 0, txBytes: 0 },
    memory: { ramMib: null, rssMib: null },
    memoryReads: 0,
    holdNextMemoryRead: null,
    threads: [],
    hasRecord: true,
  };

  const folder = mkdtempSync(join(tmpdir(), 'imp-sampler-'));

  onTestFinished(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  const buildReaders = (): Parameters<typeof createResourceSampler>[0] => ({
    now: () => state.now,
    host: buildStubHostResources({
      cgroups: { ...buildStubCpuCgroups().cgroups, readCpuStat: () => state.cpu },
      readCpuTicks: () => Promise.resolve(state.ticks),
      readVmMemory: async () => {
        const hold = state.holdNextMemoryRead;

        state.holdNextMemoryRead = null;
        state.memoryReads += 1;

        await hold;

        return state.memory;
      },
      threads: { readThreadIds: () => Promise.resolve(state.threads ?? []) },
    }),
    readNetBytes: () => state.net,
    starts: {
      read: (vmID) => {
        const path = join(folder, vmID);

        return existsSync(path)
          ? UsageStartSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
          : null;
      },
      write: (_, vmID, start) => {
        if (!state.hasRecord) {
          return false;
        }

        writeFileSync(join(folder, vmID), JSON.stringify(start));

        return true;
      },
    },
  });

  return {
    state,

    // where the starts of the VMs are stored
    folder,
    sampler: createResourceSampler(buildReaders()),

    // the sampler of the next run of impd, which has only the stored starts
    restart: () => createResourceSampler(buildReaders()),
  };
}

test('#readVmUsage answers nothing on its first look at a VM', async () => {
  const ctx = setupTest();

  ctx.state.cpu = { usageUsec: 9_000_000, throttledUsec: 1_000_000 };
  ctx.state.net = { rxBytes: 500, txBytes: 50 };

  const usage = await ctx.sampler.readVmUsage({
    impId: 'a',
    handle: buildFirecrackerHandle('v_10'),
    tap: 'imp0',
  });

  expect(usage).toBeNull();
});

test('#readVmUsage gives the CPU and the traffic used since its last look', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.cpu = { usageUsec: 9_000_000, throttledUsec: 1_000_000 };
  ctx.state.net = { rxBytes: 500, txBytes: 50 };

  await ctx.sampler.readVmUsage(vm);

  ctx.state.now = 5000;
  ctx.state.cpu = { usageUsec: 11_500_000, throttledUsec: 1_200_000 };
  ctx.state.net = { rxBytes: 1500, txBytes: 80 };

  const delta = await ctx.sampler.readVmUsage(vm);

  expect(delta).toStrictEqual({
    intervalMs: 5000,
    cpuPercent: 50,
    cpuUsec: 2_500_000,
    throttledUsec: 200_000,
    netRxBytes: 1000,
    netTxBytes: 30,
  });
});

test('#readSample shows the totals since the first look, and the memory of the last', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.cpu = { usageUsec: 9_000_000, throttledUsec: 1_000_000 };
  ctx.state.net = { rxBytes: 500, txBytes: 50 };

  await ctx.sampler.readVmUsage(vm);

  ctx.state.now = 5000;
  ctx.state.cpu = { usageUsec: 11_500_000, throttledUsec: 1_200_000 };
  ctx.state.net = { rxBytes: 1500, txBytes: 80 };
  ctx.state.memory = { ramMib: 300, rssMib: 340 };

  await ctx.sampler.readVmUsage(vm);

  const sample = await ctx.sampler.readSample(vm);

  expect(sample).toStrictEqual({
    measuredAt: new Date(5000),
    cpuPercent: 50,
    cpuThrottledMs: 200,
    netRxBytes: 1000,
    netTxBytes: 30,
    ramMib: 300,
    rssMib: 340,
  });
});

test('#readVmUsage counts a counter that dropped as reset, so its whole value is new', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.net = { rxBytes: 1000, txBytes: 0 };

  await ctx.sampler.readVmUsage(vm);

  ctx.state.now = 1000;
  ctx.state.net = { rxBytes: 40, txBytes: 0 };

  const usage = await ctx.sampler.readVmUsage(vm);

  expect(usage?.netRxBytes).toBe(40);
});

test('#readVmUsage starts the counts again for a VM with a new pid', async () => {
  const ctx = setupTest();

  await ctx.sampler.readVmUsage({
    impId: 'a',
    handle: buildFirecrackerHandle('v_10'),
    tap: 'imp0',
  });

  ctx.state.now = 2000;

  const usage = await ctx.sampler.readVmUsage({
    impId: 'a',
    handle: buildFirecrackerHandle('v_11'),
    tap: 'imp0',
  });

  expect(usage).toBeNull();
});

test('#readSample counts none of what an earlier VM of the imp used', async () => {
  const ctx = setupTest();

  await ctx.sampler.readVmUsage({
    impId: 'a',
    handle: buildFirecrackerHandle('v_10'),
    tap: 'imp0',
  });

  ctx.state.now = 2000;
  ctx.state.cpu = { usageUsec: 9_000_000, throttledUsec: 1_000_000 };
  ctx.state.net = { rxBytes: 500, txBytes: 50 };

  const sample = await ctx.sampler.readSample({
    impId: 'a',
    handle: buildFirecrackerHandle('v_11'),
    tap: 'imp0',
  });

  expect(sample).toStrictEqual({
    measuredAt: new Date(2000),
    cpuThrottledMs: 0,
    netRxBytes: 0,
    netTxBytes: 0,
    ramMib: null,
    rssMib: null,
  });
});

test('#readSample keeps the totals of a VM over a restart of impd', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.cpu = { usageUsec: 9_000_000, throttledUsec: 1_000_000 };
  ctx.state.net = { rxBytes: 500, txBytes: 50 };

  await ctx.sampler.startCounting(vm);

  const restarted = ctx.restart();

  ctx.state.now = 5000;
  ctx.state.cpu = { usageUsec: 9_500_000, throttledUsec: 1_300_000 };
  ctx.state.net = { rxBytes: 1500, txBytes: 80 };

  await restarted.startCounting(vm);

  const sample = await restarted.readSample(vm);

  expect(sample).toStrictEqual({
    measuredAt: new Date(5000),
    cpuThrottledMs: 300,
    netRxBytes: 1000,
    netTxBytes: 30,
    ramMib: null,
    rssMib: null,
  });
});

test('#readVmUsage answers nothing on the first look after a restart of impd', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  await ctx.sampler.startCounting(vm);

  ctx.state.now = 5000;
  ctx.state.net = { rxBytes: 1500, txBytes: 80 };

  const usage = await ctx.restart().readVmUsage(vm);

  expect(usage).toBeNull();
});

test('#readSample adds to its totals when a counter starts again', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.net = { rxBytes: 1000, txBytes: 100 };

  await ctx.sampler.startCounting(vm);

  ctx.state.net = { rxBytes: 1700, txBytes: 170 };

  await ctx.sampler.readVmUsage(vm);

  ctx.state.net = { rxBytes: 40, txBytes: 4 };

  await ctx.sampler.readVmUsage(vm);

  const sample = await ctx.sampler.readSample(vm);

  expect([sample.netRxBytes, sample.netTxBytes]).toStrictEqual([740, 74]);
});

test('#readSample keeps the totals of a counter that started again before a restart of impd', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.net = { rxBytes: 1000, txBytes: 100 };

  await ctx.sampler.startCounting(vm);

  ctx.state.net = { rxBytes: 1700, txBytes: 170 };

  await ctx.sampler.readVmUsage(vm);

  ctx.state.net = { rxBytes: 40, txBytes: 4 };

  await ctx.sampler.readVmUsage(vm);

  ctx.state.net = { rxBytes: 60, txBytes: 6 };

  const sample = await ctx.restart().readSample(vm);

  expect([sample.netRxBytes, sample.netTxBytes]).toStrictEqual([760, 76]);
});

test('#readSample counts a whole counter that started again while impd was down', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.net = { rxBytes: 1000, txBytes: 100 };

  await ctx.sampler.startCounting(vm);

  ctx.state.net = { rxBytes: 40, txBytes: 4 };

  const sample = await ctx.restart().readSample(vm);

  expect([sample.netRxBytes, sample.netTxBytes]).toStrictEqual([40, 4]);
});

test('#readSample counts traffic from the first look that finds the tap', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.net = { rxBytes: 1000, txBytes: 100 };

  await ctx.sampler.startCounting({ ...vm, tap: null });
  await ctx.sampler.readVmUsage(vm);

  ctx.state.net = { rxBytes: 1040, txBytes: 104 };

  await ctx.sampler.readVmUsage(vm);

  const sample = await ctx.sampler.readSample(vm);

  expect([sample.netRxBytes, sample.netTxBytes]).toStrictEqual([40, 4]);
});

test('#readSample keeps the throttled total when the first look after a restart finds no cgroup', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.cpu = { usageUsec: 0, throttledUsec: 100_000 };

  await ctx.sampler.startCounting(vm);

  const restarted = ctx.restart();

  ctx.state.cpu = null;

  await restarted.startCounting(vm);

  ctx.state.cpu = { usageUsec: 0, throttledUsec: 190_000 };

  await restarted.readVmUsage(vm);

  const sample = await restarted.readSample(vm);

  expect(sample.cpuThrottledMs).toBe(90);
});

test('#readSample keeps the totals over a restart when the first store of their start failed', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.net = { rxBytes: 1000, txBytes: 100 };

  rmSync(ctx.folder, { recursive: true });

  await ctx.sampler.startCounting(vm);

  mkdirSync(ctx.folder);

  ctx.state.net = { rxBytes: 1040, txBytes: 104 };

  await ctx.sampler.readVmUsage(vm);

  const sample = await ctx.restart().readSample(vm);

  expect([sample.netRxBytes, sample.netTxBytes]).toStrictEqual([40, 4]);
});

test('#readSample keeps the totals over a restart when the VM had no record at the first look', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.net = { rxBytes: 1000, txBytes: 100 };
  ctx.state.hasRecord = false;

  await ctx.sampler.startCounting(vm);

  ctx.state.hasRecord = true;
  ctx.state.net = { rxBytes: 1040, txBytes: 104 };

  await ctx.sampler.readVmUsage(vm);

  const sample = await ctx.restart().readSample(vm);

  expect([sample.netRxBytes, sample.netTxBytes]).toStrictEqual([40, 4]);
});

test('#readSample shows no total until a look after a restart reads its counter', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.net = { rxBytes: 1000, txBytes: 100 };

  await ctx.sampler.startCounting(vm);

  const sample = await ctx.restart().readSample({ ...vm, tap: null });

  expect([sample.netRxBytes, sample.netTxBytes]).toStrictEqual([0, 0]);
});

test('#readSample keeps the throttled total while the VM has no cgroup to read', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.cpu = { usageUsec: 0, throttledUsec: 50_000 };

  await ctx.sampler.startCounting(vm);

  ctx.state.cpu = { usageUsec: 0, throttledUsec: 90_000 };

  await ctx.sampler.readVmUsage(vm);

  ctx.state.cpu = null;

  await ctx.sampler.readVmUsage(vm);

  const sample = await ctx.sampler.readSample(vm);

  expect(sample.cpuThrottledMs).toBe(40);
});

test('#readVmUsage counts the ticks of the pid when the VM has no cgroup', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.cpu = null;
  ctx.state.ticks = 100;

  await ctx.sampler.readVmUsage(vm);

  ctx.state.now = 1000;
  ctx.state.ticks = 150;

  const usage = await ctx.sampler.readVmUsage(vm);

  expect(usage?.cpuPercent).toBe(50);
});

test('#readSample answers the cached sample of a pid without reading again', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  const first = await ctx.sampler.readSample(vm);
  const again = await ctx.sampler.readSample(vm);

  expect(again).toBe(first);
  expect(ctx.state.memoryReads).toBe(1);
});

test('#readSample reads again for an imp keepOnly dropped', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  await ctx.sampler.readSample(vm);

  ctx.sampler.keepOnly(new Set());

  await ctx.sampler.readSample(vm);

  expect(ctx.state.memoryReads).toBe(2);
});

test('#keepOnly keeps the samples of the imps it names', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  await ctx.sampler.readSample(vm);

  ctx.sampler.keepOnly(new Set(['a']));

  await ctx.sampler.readSample(vm);

  expect(ctx.state.memoryReads).toBe(1);
});

test('#startCounting takes a new baseline for the next VM, though its tap holds earlier traffic', async () => {
  const ctx = setupTest();

  ctx.state.net = { rxBytes: 9000, txBytes: 900 };

  await ctx.sampler.startCounting({
    impId: 'a',
    handle: buildFirecrackerHandle('v_10'),
    tap: 'imp0',
  });

  const next = { impId: 'a', handle: buildFirecrackerHandle('v_11'), tap: 'imp0' };

  ctx.state.net = { rxBytes: 9100, txBytes: 910 };

  await ctx.sampler.startCounting(next);

  const sample = await ctx.sampler.readSample(next);

  expect(sample.netRxBytes).toBe(0);
});

test('#startCounting counts the traffic after the baseline only', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.cpu = { usageUsec: 4_000_000, throttledUsec: 0 };
  ctx.state.memory = { ramMib: null, rssMib: null };
  ctx.state.net = { rxBytes: 9100, txBytes: 910 };
  ctx.state.now = 7000;

  await ctx.sampler.startCounting(vm);

  ctx.state.now = 12_000;
  ctx.state.net = { rxBytes: 9150, txBytes: 915 };

  await ctx.sampler.readVmUsage(vm);

  const sample = await ctx.sampler.readSample(vm);

  expect(sample).toStrictEqual({
    measuredAt: new Date(12_000),
    cpuPercent: 0,
    cpuThrottledMs: 0,
    netRxBytes: 50,
    netTxBytes: 5,
    ramMib: null,
    rssMib: null,
  });
});

test('#readLastSeenAt answers null for an imp the sampler never saw', () => {
  const ctx = setupTest();

  expect(ctx.sampler.readLastSeenAt('a')).toBeNull();
});

test('#readLastSeenAt answers the time of the last look at the imp', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.now = 1000;

  await ctx.sampler.readVmUsage(vm);

  ctx.state.now = 4000;

  await ctx.sampler.readVmUsage(vm);

  expect(ctx.sampler.readLastSeenAt('a')).toStrictEqual(new Date(4000));
});

test('#readLastSeenAt answers null for an imp keepOnly dropped', async () => {
  const ctx = setupTest();

  await ctx.sampler.readVmUsage({
    impId: 'a',
    handle: buildFirecrackerHandle('v_10'),
    tap: 'imp0',
  });

  ctx.sampler.keepOnly(new Set());

  expect(ctx.sampler.readLastSeenAt('a')).toBeNull();
});

test('#listThreadOwners lists the VM that had the thread at an earlier look', async () => {
  const ctx = setupTest();
  const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };

  ctx.state.threads = [10, 4242];

  await ctx.sampler.readVmUsage(vm);

  ctx.state.threads = [10];

  await ctx.sampler.readVmUsage(vm);

  ctx.state.threads = null;

  await ctx.sampler.readVmUsage(vm);

  expect(ctx.sampler.listThreadOwners(4242)).toStrictEqual(['v_10']);
});

test('#listThreadOwners lists no imp for a thread no VM had', async () => {
  const ctx = setupTest();

  ctx.state.threads = [10, 4242];

  await ctx.sampler.readVmUsage({
    impId: 'a',
    handle: buildFirecrackerHandle('v_10'),
    tap: 'imp0',
  });

  expect(ctx.sampler.listThreadOwners(7777)).toStrictEqual([]);
});

test('#listThreadOwners forgets the threads of an earlier Firecracker of the imp', async () => {
  const ctx = setupTest();

  ctx.state.threads = [10, 4242];

  await ctx.sampler.readVmUsage({
    impId: 'a',
    handle: buildFirecrackerHandle('v_10'),
    tap: 'imp0',
  });

  ctx.state.threads = [11, 5151];

  await ctx.sampler.readVmUsage({
    impId: 'a',
    handle: buildFirecrackerHandle('v_11'),
    tap: 'imp0',
  });

  expect(ctx.sampler.listThreadOwners(4242)).toStrictEqual([]);
});

test('#readVmUsage leaves a later boot alone when a look at an earlier boot finishes after it started counting', async () => {
  const ctx = setupTest();
  const release = Promise.withResolvers<void>();
  const earlier = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };
  const later = { impId: 'a', handle: buildFirecrackerHandle('v_11'), tap: 'imp0' };

  ctx.state.now = 100;
  ctx.state.holdNextMemoryRead = release.promise;

  const looking = ctx.sampler.readVmUsage(earlier);

  ctx.state.now = 200;
  ctx.state.cpu = { usageUsec: 1_000_000, throttledUsec: 0 };

  await ctx.sampler.startCounting(later);

  release.resolve();

  await looking;

  ctx.state.now = 1200;
  ctx.state.cpu = { usageUsec: 1_500_000, throttledUsec: 0 };

  const delta = await ctx.sampler.readVmUsage(later);

  expect(ctx.sampler.readLastSeenAt('a')).toStrictEqual(new Date(1200));

  expect(delta).toStrictEqual({
    intervalMs: 1000,
    cpuPercent: 50,
    cpuUsec: 500_000,
    throttledUsec: 0,
    netRxBytes: 0,
    netTxBytes: 0,
  });
});

test('#readVmUsage leaves a later boot alone when a look at an earlier boot starts after it started counting', async () => {
  const ctx = setupTest();
  const earlier = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };
  const later = { impId: 'a', handle: buildFirecrackerHandle('v_11'), tap: 'imp0' };

  ctx.state.now = 100;
  ctx.state.cpu = { usageUsec: 1_000_000, throttledUsec: 0 };
  ctx.state.threads = [4242];

  await ctx.sampler.startCounting(later);

  ctx.state.now = 200;
  ctx.state.threads = [9999];

  await ctx.sampler.readVmUsage(earlier);

  ctx.state.now = 1100;
  ctx.state.cpu = { usageUsec: 1_500_000, throttledUsec: 0 };
  ctx.state.threads = [4242];

  const delta = await ctx.sampler.readVmUsage(later);

  expect({ delta, owners: ctx.sampler.listThreadOwners(4242) }).toStrictEqual({
    delta: {
      intervalMs: 1000,
      cpuPercent: 50,
      cpuUsec: 500_000,
      throttledUsec: 0,
      netRxBytes: 0,
      netTxBytes: 0,
    },
    owners: ['v_11'],
  });

  expect(ctx.sampler.listThreadOwners(9999)).toStrictEqual([]);
});

test.each([100, 200])(
  '#readSample keeps the newer measurement of a single boot when a read from 100 completes after one from %i',
  async (nowMs) => {
    const ctx = setupTest();
    const vm = { impId: 'a', handle: buildFirecrackerHandle('v_10'), tap: 'imp0' };
    const gate = Promise.withResolvers<void>();

    ctx.state.now = 100;
    ctx.state.holdNextMemoryRead = gate.promise;

    const early = ctx.sampler.readSample(vm);

    await waitFor(() => {
      expect(ctx.state.memoryReads).toBe(1);
    });

    ctx.state.now = nowMs;
    ctx.state.memory = { ramMib: 100, rssMib: 40 };

    await ctx.sampler.readVmUsage(vm);

    ctx.state.memory = { ramMib: 125, rssMib: 60 };

    gate.resolve();

    await early;

    const latest = await ctx.sampler.readSample(vm);

    expect([latest.measuredAt, latest.ramMib, latest.rssMib]).toStrictEqual([
      new Date(nowMs),
      100,
      40,
    ]);
  },
);

test('it counts CPU and keeps the previous traffic baseline across a missed network reading', async () => {
  const ctx = setupTest();
  const vm = { impId: 'fern', handle: buildFirecrackerHandle('v_fern'), tap: 'tap8' };

  ctx.state.net = { rxBytes: 1000, txBytes: 900 };

  await ctx.sampler.startCounting(vm);

  ctx.state.now = 1000;
  ctx.state.cpu = { usageUsec: 200_000, throttledUsec: 3000 };

  const during = await ctx.sampler.readVmUsage({ ...vm, tap: null });

  const seen = ctx.sampler.readLastSeenAt('fern');

  ctx.state.now = 2000;
  ctx.state.net.rxBytes = 1020;
  ctx.state.net.txBytes = 930;

  const after = await ctx.sampler.readVmUsage(vm);

  expect({ during, seen, after }).toStrictEqual({
    during: {
      intervalMs: 1000,
      cpuPercent: 20,
      cpuUsec: 200_000,
      throttledUsec: 3000,
      netRxBytes: 0,
      netTxBytes: 0,
    },
    seen: new Date(1000),
    after: {
      intervalMs: 1000,
      cpuPercent: 0,
      cpuUsec: 0,
      throttledUsec: 0,
      netRxBytes: 20,
      netTxBytes: 30,
    },
  });
});

test('it resets the CPU baseline when it switches to ticks and back', async () => {
  const ctx = setupTest();
  const vm = { impId: 'elm', handle: buildFirecrackerHandle('v_elm'), tap: 'tap9' };

  ctx.state.cpu = { usageUsec: 100_000_000, throttledUsec: 50_000 };

  await ctx.sampler.startCounting(vm);

  ctx.state.cpu = null;
  ctx.state.ticks = 8000;
  ctx.state.now = 1000;

  const fallback = await ctx.sampler.readVmUsage(vm);

  ctx.state.cpu = { usageUsec: 101_000_000, throttledUsec: 51_000 };
  ctx.state.now = 2000;

  const restored = await ctx.sampler.readVmUsage(vm);

  expect([
    fallback?.cpuUsec,
    fallback?.throttledUsec,
    restored?.cpuUsec,
    restored?.throttledUsec,
  ]).toStrictEqual([0, 0, 0, 0]);
});
