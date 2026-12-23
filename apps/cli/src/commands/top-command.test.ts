import { expect, onTestFinished, test } from 'bun:test';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { buildStubCpuCgroups } from '@impz/daemon/test-utils/vm/build-stub-cpu-cgroups';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startImpdHost } from '../test-utils/start-impd-host';
import { formatTop } from './top-command';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return {
    startBox: async () => {
      const cpu = buildStubCpuCgroups();

      const box = await startImpdHost(stack, { env: {}, cgroups: cpu.cgroups });

      return { ...box, cpuStats: cpu.cpuStats };
    },
  };
}

test('#formatTop lists the busiest imp first, with disk use, traffic, wakes and awake time', () => {
  const { diskUsage, ...idle } = buildMockImp({
    name: 'idle',
    state: 'running',
    diskMib: 8192,
    ramMib: 300,
    cpu: { limit: null, weight: 100 },
    resources: {
      wakeCount: 3,
      awakeMs: 90_000,
      sample: {
        measuredAt: new Date(0),
        since: new Date(0),
        cpuPercent: 2,
        cpuThrottledMs: 0,
        netRxBytes: 2048,
        netTxBytes: 10,
      },
    },
  });

  const busy = buildMockImp({
    name: 'busy',
    state: 'running',
    diskMib: 8192,
    ramMib: 300,
    cpu: { limit: 0.5, weight: 200 },
    diskUsage: { exclusiveBytes: 1203 * 1_048_576, isPartial: false, isUpperBound: true },
    resources: {
      wakeCount: 0,
      awakeMs: 7_200_000,
      sample: {
        measuredAt: new Date(0),
        since: new Date(0),
        cpuPercent: 50,
        cpuThrottledMs: 4000,
        netRxBytes: 2048,
        netTxBytes: 10,
      },
    },
  });

  const rows = formatTop([idle, busy])
    .split('\n')
    .map((row) => row.split(/\s{2,}/u));

  expect(rows).toStrictEqual([
    [
      'NAME',
      'STATE',
      'CPU',
      'WEIGHT',
      'THROTTLED',
      'RAM',
      'DISK',
      'NET IN',
      'NET OUT',
      'WAKES',
      'AWAKE',
    ],
    [
      'busy',
      'running',
      '50% / 0.5',
      '200',
      '4s',
      '300 MiB',
      '<=1.2 GiB / 8.0 GiB',
      '2.0 KiB',
      '10 B',
      '0',
      '2h 0m',
    ],
    ['idle', 'running', '2%', '100', '0s', '300 MiB', '- / 8.0 GiB', '2.0 KiB', '10 B', '3', '1m'],
  ]);
});

test('#topCommand prints an imp with the throttling and weight that impd’s own ticker sampled', async () => {
  const ctx = setupTest();

  const box = await ctx.startBox();

  box.setClock(Date.parse('2026-10-02T12:00:00Z'));

  await box.createTestImage('base');

  const created = await createReadyImp(box.client, { name: 'pr-142', cpuWeight: 50 });

  await box.tickers.fire('resources');

  box.advance(5000);
  box.cpuStats.set(created.id, { usageUsec: 2_500_000, throttledUsec: 2_000_000 });

  await box.tickers.fire('resources');

  const result = await runCLIInProcess({
    args: ['top', '--once', '--human'],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  expect(result).toStrictEqual({
    stdout:
      'NAME    STATE    CPU  WEIGHT  THROTTLED  RAM      DISK         NET IN  NET OUT  WAKES  AWAKE\n' +
      'pr-142  running  50%  50      2s         300 MiB  - / 1.0 MiB  0 B     0 B      0      5s\n',
    stderr: '',
    code: 0,
  });
});

test('#topCommand prints the imps as one line of JSON by default', async () => {
  const ctx = setupTest();

  const box = await ctx.startBox();

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['top'],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  expect(result.stdout.split('\n')).toStrictEqual([expect.any(String), '']);
  expect(JSON.parse(result.stdout)).toMatchObject([{ name: 'dev' }]);
});

test('#topCommand prints the table once with --human --once', async () => {
  const ctx = setupTest();

  const box = await ctx.startBox();

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['top', '--human', '--once'],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const [header, row] = result.stdout.split('\n');

  expect(header).toStartWith('NAME');
  expect(row).toStartWith('dev');
});
