import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitFor } from '@zgeoff/testing';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubHostResources } from '../../test-utils/vm/build-stub-host-resources';
import type { CpuStat } from '../../vm/backends/firecracker/cpu-cgroups';
import { UsageStartSchema } from '../../vm/backends/firecracker/group-record';
import type { HostResources } from '../../vm/host/host-resources';
import { createVMUsage } from './create-vm-usage';

function setupTest() {
  const state: {
    cpu: CpuStat | null;
    ticks: number | null;

    // null while the VM has no network interface to read
    net: { rxBytes: number; txBytes: number } | null;
    memory: { ramMib: number | null; rssMib: number | null };
    memoryReads: number;
    holdNextMemoryRead: Promise<void> | null;

    // whether the VM has a record to keep its start in
    hasRecord: boolean;
  } = {
    cpu: { usageUsec: 0, throttledUsec: 0 },
    ticks: 0,
    net: { rxBytes: 0, txBytes: 0 },
    memory: { ramMib: null, rssMib: null },
    memoryReads: 0,
    holdNextMemoryRead: null,
    hasRecord: true,
  };

  const folder = mkdtempSync(join(tmpdir(), 'imp-usage-'));

  onTestFinished(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  const buildReaders = (): Parameters<typeof createVMUsage>[0] => ({
    host: buildStubHostResources({
      cgroups: { ...buildStubCpuCgroups().cgroups, readCpuStat: () => state.cpu },
      readCpuTicks: () => Promise.resolve(state.ticks),
      readVmMemory: async () => {
        const hold = state.holdNextMemoryRead;
        const memory = state.memory;

        state.holdNextMemoryRead = null;
        state.memoryReads += 1;

        await hold;

        return memory;
      },
    }),
    readNetBytes: () => state.net,
    findInterface: () => 'imp0',
    readImp: (vmID) => {
      const imp = vmID === 'v_gone' ? null : { id: 'a', slot: 1 };

      return Promise.resolve(imp);
    },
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
    usage: createVMUsage(buildReaders()),

    // the reader of the next run of impd, which has only the stored starts
    restart: () => createVMUsage(buildReaders()),

    // a reader on a host that reads all the counters of a VM at once, or none
    openOnHost: (readUsage: NonNullable<HostResources['readUsage']>) => {
      const readers = buildReaders();

      return createVMUsage({ ...readers, host: { ...readers.host, readUsage } });
    },
  };
}

test('#readUsage counts from the start of the VM', async () => {
  const ctx = setupTest();

  ctx.state.cpu = { usageUsec: 9_000_000, throttledUsec: 1_000_000 };
  ctx.state.net = { rxBytes: 500, txBytes: 50 };

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.cpu = { usageUsec: 11_500_000, throttledUsec: 1_200_000 };
  ctx.state.net = { rxBytes: 1500, txBytes: 80 };

  const usage = await ctx.usage.readUsage('v_10');

  expect(usage).toStrictEqual({
    cpuMs: 2500,
    throttledMs: 200,
    receivedBytes: 1000,
    sentBytes: 30,
  });
});

test('#readUsage counts nothing at the first look at a VM that nobody started counting', async () => {
  const ctx = setupTest();

  ctx.state.cpu = { usageUsec: 9_000_000, throttledUsec: 1_000_000 };
  ctx.state.net = { rxBytes: 500, txBytes: 50 };

  const usage = await ctx.usage.readUsage('v_10');

  expect(usage).toStrictEqual({
    cpuMs: 0,
    throttledMs: 0,
    receivedBytes: 0,
    sentBytes: 0,
  });
});

test('#readUsage answers null for a VM that no imp has', async () => {
  const ctx = setupTest();

  const usage = await ctx.usage.readUsage('v_gone');

  expect(usage).toBeNull();
});

test('#readUsage counts none of what an earlier VM of the imp used', async () => {
  const ctx = setupTest();

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.cpu = { usageUsec: 9_000_000, throttledUsec: 1_000_000 };
  ctx.state.net = { rxBytes: 500, txBytes: 50 };

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_11');

  ctx.state.net = { rxBytes: 550, txBytes: 55 };

  const usage = await ctx.usage.readUsage('v_11');

  expect(usage).toStrictEqual({
    cpuMs: 0,
    throttledMs: 0,
    receivedBytes: 50,
    sentBytes: 5,
  });
});

test('#readUsage keeps the throttled time and the traffic over a restart of impd', async () => {
  const ctx = setupTest();

  ctx.state.cpu = { usageUsec: 9_000_000, throttledUsec: 1_000_000 };
  ctx.state.net = { rxBytes: 500, txBytes: 50 };

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.cpu = { usageUsec: 9_500_000, throttledUsec: 1_300_000 };
  ctx.state.net = { rxBytes: 1500, txBytes: 80 };

  const usage = await ctx.restart().readUsage('v_10');

  expect(usage).toStrictEqual({
    cpuMs: 0,
    throttledMs: 300,
    receivedBytes: 1000,
    sentBytes: 30,
  });
});

test('#readUsage adds to its totals when a counter starts again', async () => {
  const ctx = setupTest();

  ctx.state.net = { rxBytes: 1000, txBytes: 100 };

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.cpu = { usageUsec: 500_000, throttledUsec: 0 };
  ctx.state.net = { rxBytes: 1700, txBytes: 170 };

  await ctx.usage.readUsage('v_10');

  ctx.state.cpu = { usageUsec: 20_000, throttledUsec: 0 };
  ctx.state.net = { rxBytes: 40, txBytes: 4 };

  const usage = await ctx.usage.readUsage('v_10');

  expect(usage).toMatchObject({
    cpuMs: 520,
    receivedBytes: 740,
    sentBytes: 74,
  });
});

test('#readUsage keeps the totals of a counter that started again before a restart of impd', async () => {
  const ctx = setupTest();

  ctx.state.net = { rxBytes: 1000, txBytes: 100 };

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.net = { rxBytes: 1700, txBytes: 170 };

  await ctx.usage.readUsage('v_10');

  ctx.state.net = { rxBytes: 40, txBytes: 4 };

  await ctx.usage.readUsage('v_10');

  ctx.state.net = { rxBytes: 60, txBytes: 6 };

  const usage = await ctx.restart().readUsage('v_10');

  expect(usage).toMatchObject({ receivedBytes: 760, sentBytes: 76 });
});

test('#readUsage counts a whole counter that started again while impd was down', async () => {
  const ctx = setupTest();

  ctx.state.net = { rxBytes: 1000, txBytes: 100 };

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.net = { rxBytes: 40, txBytes: 4 };

  const usage = await ctx.restart().readUsage('v_10');

  expect(usage).toMatchObject({ receivedBytes: 40, sentBytes: 4 });
});

test('#readUsage counts traffic from the first look that can read the network', async () => {
  const ctx = setupTest();

  ctx.state.net = null;

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.net = { rxBytes: 1000, txBytes: 100 };

  await ctx.usage.readUsage('v_10');

  ctx.state.net = { rxBytes: 1040, txBytes: 104 };

  const usage = await ctx.usage.readUsage('v_10');

  expect(usage).toMatchObject({ receivedBytes: 40, sentBytes: 4 });
});

test('#readUsage keeps the traffic total across a look that could not read the network', async () => {
  const ctx = setupTest();

  ctx.state.net = { rxBytes: 1000, txBytes: 900 };

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.net = { rxBytes: 1010, txBytes: 910 };

  await ctx.usage.readUsage('v_10');

  ctx.state.cpu = { usageUsec: 200_000, throttledUsec: 3000 };
  ctx.state.net = null;

  const during = await ctx.usage.readUsage('v_10');

  ctx.state.net = { rxBytes: 1020, txBytes: 930 };

  const after = await ctx.usage.readUsage('v_10');

  expect([during, after]).toMatchObject([
    { cpuMs: 200, throttledMs: 3, receivedBytes: 10, sentBytes: 10 },
    { cpuMs: 200, throttledMs: 3, receivedBytes: 20, sentBytes: 30 },
  ]);
});

test('#readUsage gives no traffic total until a look after a restart can read the network', async () => {
  const ctx = setupTest();

  ctx.state.net = { rxBytes: 1000, txBytes: 100 };

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.net = null;

  const usage = await ctx.restart().readUsage('v_10');

  expect(usage).toStrictEqual({
    cpuMs: 0,
    throttledMs: 0,
    receivedBytes: null,
    sentBytes: null,
  });
});

test('#readUsage keeps the throttled total when the first look after a restart finds no cgroup', async () => {
  const ctx = setupTest();

  ctx.state.cpu = { usageUsec: 0, throttledUsec: 100_000 };

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  const restarted = ctx.restart();

  ctx.state.cpu = null;

  await restarted.readUsage('v_10');

  ctx.state.cpu = { usageUsec: 0, throttledUsec: 190_000 };

  const usage = await restarted.readUsage('v_10');

  expect(usage?.throttledMs).toBe(90);
});

test('#readUsage keeps the throttled total while the VM has no cgroup to read', async () => {
  const ctx = setupTest();

  ctx.state.cpu = { usageUsec: 0, throttledUsec: 50_000 };

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.cpu = { usageUsec: 0, throttledUsec: 90_000 };

  await ctx.usage.readUsage('v_10');

  ctx.state.cpu = null;

  const usage = await ctx.usage.readUsage('v_10');

  expect(usage?.throttledMs).toBe(40);
});

test('#readUsage keeps the totals over a restart when the first store of their start failed', async () => {
  const ctx = setupTest();

  ctx.state.net = { rxBytes: 1000, txBytes: 100 };

  rmSync(ctx.folder, { recursive: true });

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  mkdirSync(ctx.folder);

  ctx.state.net = { rxBytes: 1040, txBytes: 104 };

  await ctx.usage.readUsage('v_10');

  const usage = await ctx.restart().readUsage('v_10');

  expect(usage).toMatchObject({ receivedBytes: 40, sentBytes: 4 });
});

test('#readUsage keeps the totals over a restart when the VM had no record at the first look', async () => {
  const ctx = setupTest();

  ctx.state.net = { rxBytes: 1000, txBytes: 100 };
  ctx.state.hasRecord = false;

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.hasRecord = true;
  ctx.state.net = { rxBytes: 1040, txBytes: 104 };

  await ctx.usage.readUsage('v_10');

  const usage = await ctx.restart().readUsage('v_10');

  expect(usage).toMatchObject({ receivedBytes: 40, sentBytes: 4 });
});

test('#readUsage counts the ticks of the process when the VM has no cgroup', async () => {
  const ctx = setupTest();

  ctx.state.cpu = null;
  ctx.state.ticks = 100;

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.ticks = 150;

  const usage = await ctx.usage.readUsage('v_10');

  expect(usage?.cpuMs).toBe(500);
});

test('#readUsage adds no CPU time when it changes to ticks and back, and all of the throttled time', async () => {
  const ctx = setupTest();

  ctx.state.cpu = { usageUsec: 100_000_000, throttledUsec: 50_000 };

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.cpu = null;
  ctx.state.ticks = 8000;

  const fallback = await ctx.usage.readUsage('v_10');

  ctx.state.cpu = { usageUsec: 101_000_000, throttledUsec: 51_000 };

  const restored = await ctx.usage.readUsage('v_10');

  expect([fallback, restored]).toMatchObject([
    { cpuMs: 0, throttledMs: 0 },
    { cpuMs: 0, throttledMs: 1 },
  ]);
});

test('#readUsage leaves a later boot alone when a look at an earlier boot starts after it started counting', async () => {
  const ctx = setupTest();

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.cpu = { usageUsec: 1_000_000, throttledUsec: 0 };

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_11');

  ctx.state.cpu = { usageUsec: 1_200_000, throttledUsec: 0 };

  await ctx.usage.readUsage('v_10');

  ctx.state.cpu = { usageUsec: 1_500_000, throttledUsec: 0 };

  const usage = await ctx.usage.readUsage('v_11');

  expect(usage?.cpuMs).toBe(500);
});

test('#readUsage leaves a later boot alone when a look at an earlier boot finishes after it started counting', async () => {
  const ctx = setupTest();
  const release = Promise.withResolvers<void>();

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.holdNextMemoryRead = release.promise;

  const looking = ctx.usage.readUsage('v_10');

  await waitFor(() => {
    expect(ctx.state.memoryReads).toBe(2);
  });

  ctx.state.cpu = { usageUsec: 1_000_000, throttledUsec: 0 };

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_11');

  release.resolve();

  await looking;

  ctx.state.cpu = { usageUsec: 1_500_000, throttledUsec: 0 };

  const usage = await ctx.usage.readUsage('v_11');

  expect(usage?.cpuMs).toBe(500);
});

test('#readCPUMs counts the process alone, and takes nothing from the total that #readUsage counts', async () => {
  const ctx = setupTest();

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.cpu = { usageUsec: 400_000, throttledUsec: 0 };
  ctx.state.ticks = 15;

  const cpuMs = await ctx.usage.readCPUMs('v_10');

  ctx.state.cpu = { usageUsec: 900_000, throttledUsec: 0 };

  const usage = await ctx.usage.readUsage('v_10');

  expect({ cpuMs, total: usage?.cpuMs }).toStrictEqual({ cpuMs: 150, total: 900 });
});

test('#readCPUMs answers null when nobody can read the process', async () => {
  const ctx = setupTest();

  ctx.state.ticks = null;

  const cpuMs = await ctx.usage.readCPUMs('v_10');

  expect(cpuMs).toBeNull();
});

test('#readMemory keeps the newer look when an earlier one finishes after it', async () => {
  const ctx = setupTest();
  const release = Promise.withResolvers<void>();

  await ctx.usage.startCounting({ id: 'a', slot: 1 }, 'v_10');

  ctx.state.cpu = { usageUsec: 100_000, throttledUsec: 0 };
  ctx.state.memory = { ramMib: 125, rssMib: 60 };
  ctx.state.holdNextMemoryRead = release.promise;

  const early = ctx.usage.readUsage('v_10');

  await waitFor(() => {
    expect(ctx.state.memoryReads).toBe(2);
  });

  ctx.state.cpu = { usageUsec: 300_000, throttledUsec: 0 };
  ctx.state.memory = { ramMib: 100, rssMib: 40 };

  await ctx.usage.readUsage('v_10');

  release.resolve();

  const late = await early;
  const memory = await ctx.usage.readMemory('v_10');

  expect(late?.cpuMs).toBe(300);
  expect(memory).toStrictEqual({ ramMib: 100, rssMib: 40 });
});

test('#readMemory answers the last look without looking again', async () => {
  const ctx = setupTest();

  const first = await ctx.usage.readMemory('v_10');
  const again = await ctx.usage.readMemory('v_10');

  expect(again).toBe(first);
  expect(ctx.state.memoryReads).toBe(1);
});

test('#readMemory answers for a VM whose counters nobody can read', async () => {
  const ctx = setupTest();

  ctx.state.memory = { ramMib: 300, rssMib: 340 };

  const blind = ctx.openOnHost(() => Promise.resolve(null));

  const usage = await blind.readUsage('v_10');
  const memory = await blind.readMemory('v_10');

  expect({ usage, memory }).toStrictEqual({ usage: null, memory: { ramMib: 300, rssMib: 340 } });
});

test('#startCounting counts from its look though a later one that read no counters ended first', async () => {
  const ctx = setupTest();
  const release = Promise.withResolvers<void>();

  const readings = [
    { source: 'cgroup' as const, cpuMs: 10, throttledMs: 1, network: null },
    null,
    { source: 'cgroup' as const, cpuMs: 60, throttledMs: 6, network: null },
  ];

  const opened = ctx.openOnHost(() => Promise.resolve(readings.shift() ?? null));

  ctx.state.holdNextMemoryRead = release.promise;

  const starting = opened.startCounting({ id: 'a', slot: 1 }, 'v_10');

  await waitFor(() => {
    expect(ctx.state.memoryReads).toBe(1);
  });

  await opened.readUsage('v_10');

  release.resolve();

  await starting;

  const usage = await opened.readUsage('v_10');

  expect([usage?.cpuMs, usage?.throttledMs]).toStrictEqual([50, 5]);
});

test('#readMemory answers no numbers for a VM that no imp has', async () => {
  const ctx = setupTest();

  const memory = await ctx.usage.readMemory('v_gone');

  expect(memory).toStrictEqual({ ramMib: null, rssMib: null });
});

test('#keepOnly forgets the last look at each other VM', async () => {
  const ctx = setupTest();

  await ctx.usage.readUsage('v_10');
  await ctx.usage.readUsage('v_11');

  ctx.usage.keepOnly((vmID) => vmID === 'v_11');

  await ctx.usage.readMemory('v_10');
  await ctx.usage.readMemory('v_11');

  expect(ctx.state.memoryReads).toBe(3);
});
