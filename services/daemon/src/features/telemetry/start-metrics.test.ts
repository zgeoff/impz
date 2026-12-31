import { expect, mock, onTestFinished, test } from 'bun:test';
import { startInMemoryMetrics } from '@impz/shared/test-utils/start-in-memory-metrics';
import { startMetrics } from './start-metrics';

type Deps = Parameters<typeof startMetrics>[0];

type PassListener = Parameters<Deps['subscribeResources']>[0];

function setupTest() {
  const passes = new Set<PassListener>();

  const logFailure = mock<Deps['logFailure']>();

  return {
    logFailure,
    start: (readings?: Partial<Deps>) => {
      const stop = startMetrics({
        subscribeResources: (listener) => {
          passes.add(listener);

          return () => {
            passes.delete(listener);
          };
        },
        imps: { listImps: () => Promise.resolve([]) },
        readRam: () => Promise.resolve({ usedMib: 0, budgetMib: 4096 }),
        readDiskUse: () => Promise.resolve({ imps: null }),
        listParts: () => [],
        logFailure,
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

  setupTest().start({
    imps: {
      listImps: () =>
        Promise.resolve([{ state: 'sleeping' }, { state: 'sleeping' }, { state: 'error' }]),
    },
  });

  const points = await recorded.readPoints('imp.imps');

  expect(points).toStrictEqual([
    { attributes: { state: 'creating' }, value: 0 },
    { attributes: { state: 'running' }, value: 0 },
    { attributes: { state: 'sleeping' }, value: 2 },
    { attributes: { state: 'stopped' }, value: 0 },
    { attributes: { state: 'error' }, value: 1 },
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

test('it adds up the disks of the imps into imp.disk.used', async () => {
  const recorded = startInMemoryMetrics();

  setupTest().start({
    readDiskUse: () =>
      Promise.resolve({
        imps: {
          byImp: new Map([
            ['cedar', { bytes: 3_000_000_000 }],
            ['birch', { bytes: 500_000_000 }],
          ]),
        },
      }),
  });

  const points = await recorded.readPoints('imp.disk.used');

  expect(points).toStrictEqual([{ attributes: {}, value: 3_500_000_000 }]);
});

test('it leaves imp.disk.used out until impd has looked at a disk', async () => {
  const recorded = startInMemoryMetrics();

  setupTest().start({ readDiskUse: () => Promise.resolve({ imps: null }) });

  const points = await recorded.readPoints('imp.disk.used');

  expect(points).toStrictEqual([]);
});

test('it reads the gauges that each part lists', async () => {
  const recorded = startInMemoryMetrics();

  setupTest().start({
    listParts: () => [
      {
        name: 'orchard',
        listGauges: () => [
          { metric: 'imp.trees', value: 4, labels: { kind: 'apple' } },
          { metric: 'imp.trees', value: 2, labels: { kind: 'pear' } },
        ],
      },
      { name: 'meadow' },
      { name: 'pond', listGauges: () => [{ metric: 'imp.ducks', value: 7, labels: {} }] },
    ],
  });

  const trees = await recorded.readPoints('imp.trees');
  const ducks = await recorded.readPoints('imp.ducks');

  expect({ trees, ducks }).toStrictEqual({
    trees: [
      { attributes: { kind: 'apple' }, value: 4 },
      { attributes: { kind: 'pear' }, value: 2 },
    ],
    ducks: [{ attributes: {}, value: 7 }],
  });
});

test.each([
  { title: 'another part', metric: 'imp.ducks' },
  { title: 'telemetry itself', metric: 'imp.imps' },
])('it refuses a part that gives a metric of $title', (row) => {
  const ctx = setupTest();

  expect(() =>
    ctx.start({
      listParts: () => [
        { name: 'pond', listGauges: () => [{ metric: 'imp.ducks', value: 7, labels: {} }] },
        { name: 'orchard', listGauges: () => [{ metric: row.metric, value: 1, labels: {} }] },
      ],
    }),
  ).toThrow(`orchard gives the metric ${row.metric} a second time`);
});

test('it sends the other gauges when one of them fails', async () => {
  const recorded = startInMemoryMetrics();
  const ctx = setupTest();

  ctx.start({
    readRam: () => Promise.reject(new Error('no reading')),
    readDiskUse: () => Promise.resolve({ imps: { byImp: new Map([['cedar', { bytes: 42 }]]) } }),
  });

  const points = await recorded.listPoints();

  expect({
    points: points.filter((point) => point.name !== 'imp.imps'),
    logged: ctx.logFailure.mock.calls,
  }).toStrictEqual({
    points: [
      { name: 'imp.disk.used', attributes: {}, value: 42 },
      { name: 'imp.cpu.usage', attributes: {}, value: 0 },
    ],
    logged: [[expect.objectContaining({ message: 'no gauges of ram: no reading' })]],
  });
});

test('it sends the other gauges when a read of one of them hangs', async () => {
  const recorded = startInMemoryMetrics({ timeoutMs: 50 });

  setupTest().start({ readDiskUse: () => new Promise(() => {}) });

  const points = await recorded.listPoints();

  expect(new Set(points.map((point) => point.name))).toStrictEqual(
    new Set(['imp.imps', 'imp.ram.used', 'imp.ram.budget', 'imp.cpu.usage']),
  );
});

test('it reads no gauge once stopped', async () => {
  const recorded = startInMemoryMetrics();

  const stop = setupTest().start({
    imps: { listImps: () => Promise.resolve([{ state: 'running' }]) },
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
