import { expect, onTestFinished, test } from 'bun:test';
import { startInMemoryMetrics } from '@impz/shared/test-utils/start-in-memory-metrics';
import { startImpTelemetry } from './start-imp-telemetry';

type Deps = Parameters<typeof startImpTelemetry>[0];

type PassListener = Parameters<Deps['subscribeResources']>[0];

function setupTest() {
  const passes = new Set<PassListener>();

  return {
    start: (readings?: Partial<Deps>) => {
      const stop = startImpTelemetry({
        subscribeResources: (listener) => {
          passes.add(listener);

          return () => {
            passes.delete(listener);
          };
        },
        readStateCounts: () => Promise.resolve(new Map()),
        readRam: () => Promise.resolve({ usedMib: 0, budgetMib: 4096 }),
        readDiskUsedBytes: () => 0,
        readRebootReason: () => null,
        ...readings,
      });

      onTestFinished(stop);

      return stop;
    },
    publishPass: (uses: Parameters<PassListener>[0]) => {
      for (const listener of passes) {
        listener(uses);
      }
    },
  };
}

test('it reads the imps by state into imp.imps', async () => {
  const recorded = startInMemoryMetrics();

  setupTest().start({ readStateCounts: () => Promise.resolve(new Map([['sleeping', 3]])) });

  const points = await recorded.readPoints('imp.imps');

  expect(points).toStrictEqual([
    { attributes: { state: 'creating' }, value: 0 },
    { attributes: { state: 'running' }, value: 0 },
    { attributes: { state: 'sleeping' }, value: 3 },
    { attributes: { state: 'stopped' }, value: 0 },
    { attributes: { state: 'error' }, value: 0 },
  ]);
});

test('it reads the RAM in use into imp.ram.used', async () => {
  const recorded = startInMemoryMetrics();

  setupTest().start({ readRam: () => Promise.resolve({ usedMib: 600, budgetMib: 4096 }) });

  const points = await recorded.readPoints('imp.ram.used');

  expect(points).toStrictEqual([{ attributes: {}, value: 600 }]);
});

test('it reads the RAM budget into imp.ram.budget', async () => {
  const recorded = startInMemoryMetrics();

  setupTest().start({ readRam: () => Promise.resolve({ usedMib: 600, budgetMib: 4096 }) });

  const points = await recorded.readPoints('imp.ram.budget');

  expect(points).toStrictEqual([{ attributes: {}, value: 4096 }]);
});

test('it reads the disk the imps take on their own into imp.disk.used', async () => {
  const recorded = startInMemoryMetrics();

  setupTest().start({ readDiskUsedBytes: () => 3_221_225_472 });

  const points = await recorded.readPoints('imp.disk.used');

  expect(points).toStrictEqual([{ attributes: {}, value: 3_221_225_472 }]);
});

test('it reads 1 into imp.host.reboot_needed while a kernel oops needs a reboot', async () => {
  const recorded = startInMemoryMetrics();

  setupTest().start({ readRebootReason: () => 'a kernel oops' });

  const points = await recorded.readPoints('imp.host.reboot_needed');

  expect(points).toStrictEqual([{ attributes: {}, value: 1 }]);
});

test('it reads 0 into imp.host.reboot_needed while the host needs no reboot', async () => {
  const recorded = startInMemoryMetrics();

  setupTest().start({ readRebootReason: () => null });

  const points = await recorded.readPoints('imp.host.reboot_needed');

  expect(points).toStrictEqual([{ attributes: {}, value: 0 }]);
});

test('it reads no gauge once stopped', async () => {
  const recorded = startInMemoryMetrics();

  const stop = setupTest().start({
    readStateCounts: () => Promise.resolve(new Map([['running', 2]])),
  });

  stop();

  const points = await recorded.readPoints('imp.imps');

  expect(points).toStrictEqual([]);
});

test('it feeds each sampler pass to the CPU, network and awake instruments', async () => {
  const recorded = startInMemoryMetrics();
  const ctx = setupTest();

  ctx.start();

  ctx.publishPass([
    {
      intervalMs: 5000,
      cpuPercent: 50,
      throttledUsec: 500_000,
      netRxBytes: 1000,
      netTxBytes: 30,
    },
    {
      intervalMs: 5000,
      cpuPercent: 150,
      throttledUsec: 500_000,
      netRxBytes: 1000,
      netTxBytes: 30,
    },
  ]);

  const usage = await recorded.readPoints('imp.cpu.usage');
  const utilization = await recorded.readPoints('imp.cpu.utilization');
  const throttled = await recorded.readPoints('imp.cpu.throttled');
  const network = await recorded.readPoints('imp.network.io');
  const awake = await recorded.readPoints('imp.awake.time');

  expect(usage).toStrictEqual([{ attributes: {}, value: 2 }]);

  expect(utilization).toStrictEqual([
    { attributes: {}, value: expect.objectContaining({ count: 2, sum: 200 }) },
  ]);

  expect(throttled).toStrictEqual([{ attributes: {}, value: 1 }]);

  expect(network).toStrictEqual([
    { attributes: { direction: 'rx' }, value: 2000 },
    { attributes: { direction: 'tx' }, value: 60 },
  ]);

  expect(awake).toStrictEqual([{ attributes: {}, value: 10 }]);
});
