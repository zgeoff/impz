import { expect, onTestFinished, test } from 'bun:test';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { spanExporter } from '@impz/shared/test-utils/register-tracing';
import { startInMemoryMetrics } from '@impz/shared/test-utils/start-in-memory-metrics';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { updateEnv } from '@zgeoff/testing';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    env: readImpEnv(),
    frozenClockMs: Date.UTC(2026, 0, 1),
  });

  await harness.createTestImage('ubuntu');

  // boots, sleeps, wakes, runs through two looks at its use, and is restored
  const runWholeLife = async (name: string) => {
    const imp = await createReadyImp(harness.client, { name });

    await harness.client.checkpoints.create({ name, label: 'before' });
    await harness.client.imps.sleep({ name });
    await harness.client.imps.wake({ name });
    await harness.tickers.fire('resources');

    harness.advance(5000);

    await harness.tickers.fire('resources');
    await harness.client.checkpoints.restore({ name, checkpoint: 'before' });

    return imp;
  };

  return { ...harness, runWholeLife };
}

test('it keeps every metric of impd under its name', async () => {
  const recorded = startInMemoryMetrics();

  const ctx = await setupTest();

  await ctx.runWholeLife('cedar');

  const points = await recorded.listPoints();

  expect([...new Set(points.map((point) => point.name))]).toIncludeSameMembers([
    'imp.lifecycle.transitions',
    'imp.lifecycle.duration',
    'imp.governor.decisions',
    'imp.imps',
    'imp.ram.used',
    'imp.ram.budget',
    'imp.disk.used',
    'imp.host.reboot_needed',
    'imp.cpu.usage',
    'imp.cpu.utilization',
    'imp.cpu.throttled',
    'imp.awake.time',
    'imp.network.io',
  ]);
});

test('it puts no name of an imp on a metric', async () => {
  const recorded = startInMemoryMetrics();

  const ctx = await setupTest();

  await ctx.runWholeLife('cedar');
  await ctx.client.imps.remove({ name: 'cedar' });

  const points = await recorded.listPoints();

  const labels = Object.entries(Object.groupBy(points, (point) => point.name)).map(
    ([name, group = []]) => [name, group.map((point) => point.attributes)],
  );

  expect(Object.fromEntries(labels)).toStrictEqual({
    'imp.lifecycle.transitions': [
      { reason: 'created' },
      { reason: 'booted' },
      { reason: 'slept' },
      { reason: 'woke' },
      { reason: 'stopped' },
      { reason: 'restored' },
      { reason: 'removed' },
    ],
    'imp.lifecycle.duration': [
      { reason: 'booted' },
      { reason: 'slept' },
      { reason: 'woke' },
      { reason: 'restored' },
    ],
    'imp.governor.decisions': [{ decision: 'admitted' }],
    'imp.imps': [
      { state: 'creating' },
      { state: 'running' },
      { state: 'sleeping' },
      { state: 'stopped' },
      { state: 'error' },
    ],
    'imp.ram.used': [{}],
    'imp.ram.budget': [{}],
    'imp.disk.used': [{}],
    'imp.host.reboot_needed': [{}],
    'imp.cpu.usage': [{}],
    'imp.cpu.utilization': [{}],
    'imp.cpu.throttled': [{}],
    'imp.awake.time': [{}],
    'imp.network.io': [{ direction: 'rx' }, { direction: 'tx' }],
  });
});

test('it writes a span for each boot, sleep, wake and restore', async () => {
  const ctx = await setupTest();

  await ctx.runWholeLife('cedar');

  const spans = spanExporter.getFinishedSpans();

  const lives = spans
    .filter((span) => span.parentSpanContext === undefined)
    .map((span) => ({
      name: span.name,
      imp: span.attributes['imp.name'],
      steps: spans
        .filter((child) => child.parentSpanContext?.spanId === span.spanContext().spanId)
        .map((child) => child.name),
    }));

  expect(lives).toStrictEqual([
    { name: 'imp.boot', imp: 'cedar', steps: ['configure', 'instanceStart'] },
    { name: 'imp.sleep', imp: 'cedar', steps: ['pause', 'snapshot', 'kill'] },
    { name: 'imp.wake', imp: 'cedar', steps: ['load'] },
    { name: 'imp.restore', imp: 'cedar', steps: [] },
    { name: 'imp.boot', imp: 'cedar', steps: ['configure', 'instanceStart'] },
  ]);
});

test('it counts each decision about host memory', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const recorded = startInMemoryMetrics();

  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'cedar' });
  await createReadyImp(ctx.client, { name: 'hazel' });

  ctx.advance(60_000);

  await createReadyImp(ctx.client, { name: 'maple' });

  await expect(createReadyImp(ctx.client, { name: 'rowan', memoryMib: 4096 })).rejects.toThrow();

  const points = await recorded.readPoints('imp.governor.decisions');

  expect(points).toStrictEqual([
    { attributes: { decision: 'admitted' }, value: 3 },
    { attributes: { decision: 'slept' }, value: 1 },
    { attributes: { decision: 'refused' }, value: 1 },
  ]);
});

test('it shows what an imp uses while no endpoint is set', async () => {
  updateEnv('OTEL_EXPORTER_OTLP_ENDPOINT', undefined);

  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'cedar' });

  await ctx.tickers.fire('resources');

  ctx.advance(5000);

  await ctx.tickers.fire('resources');

  const imp = await ctx.client.imps.get({ name: 'cedar' });

  expect(imp.resources).toStrictEqual({
    wakeCount: 0,
    awakeMs: 5000,
    sample: {
      measuredAt: new Date(ctx.now()),
      since: new Date(ctx.now() - 5000),
      cpuPercent: 0,
      cpuThrottledMs: 0,
      netRxBytes: 0,
      netTxBytes: 0,
    },
  });
});
