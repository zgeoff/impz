import { expect, onTestFinished, test } from 'bun:test';
import { appendEvent, pruneEvents } from '@impz/durable';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { spanExporter } from '@impz/shared/test-utils/register-tracing';
import { startInMemoryMetrics } from '@impz/shared/test-utils/start-in-memory-metrics';
import { startStubCollector } from '@impz/shared/test-utils/start-stub-collector';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { updateEnv, waitFor } from '@zgeoff/testing';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const recorded = startInMemoryMetrics();

  // what the host's counters of an imp's tap hold
  const traffic = { rxBytes: 0, txBytes: 0 };

  const harness = await startTestImpd(stack, {
    env: readImpEnv(),
    frozenClockMs: Date.UTC(2026, 0, 1),
    boundaries: { imps: { readNetBytes: () => ({ ...traffic }) } },
  });

  await harness.createTestImage('ubuntu');

  // the change of a release that knows more reasons than this one
  const addUnreadableEvent = () =>
    appendEvent(harness.db, {
      at: harness.now(),
      kind: 'ImpChanged',
      targetId: null,
      operationId: null,
      payload: { ev: 'ImpChanged', imp: { name: 'cedar' }, reason: 'dreamed' },
    });

  // boots, sleeps, wakes, runs through two looks at its use, and is restored
  const runWholeLife = async (name: string) => {
    const imp = await createReadyImp(harness.client, { name });

    await harness.client.checkpoints.create({ name, label: 'before' });
    await harness.client.imps.sleep({ name });
    await harness.client.imps.wake({ name });
    await harness.tickers.fire('telemetry.resources');

    harness.advance(5000);

    await harness.tickers.fire('telemetry.resources');
    await harness.client.checkpoints.restore({ name, checkpoint: 'before' });

    return imp;
  };

  const readTransitions = async () => {
    const points = await recorded.readPoints('imp.lifecycle.transitions');

    return Object.fromEntries(
      points.map((point) => [String(point.attributes['reason']), point.value]),
    );
  };

  return { ...harness, ...recorded, traffic, addUnreadableEvent, runWholeLife, readTransitions };
}

test('it keeps every metric of impd under its name', async () => {
  startStubCollector();

  const ctx = await setupTest();

  await ctx.addUnreadableEvent();
  await ctx.runWholeLife('cedar');
  await ctx.tickers.fire('disk-usage');

  await waitFor(async () => {
    const points = await ctx.listPoints();

    expect([...new Set(points.map((point) => point.name))]).toIncludeSameMembers([
      'imp.lifecycle.transitions',
      'imp.lifecycle.duration',
      'imp.governor.decisions',
      'imp.events.dropped',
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
});

test('it puts no name of an imp on a metric', async () => {
  startStubCollector();

  const ctx = await setupTest();

  await ctx.addUnreadableEvent();
  await ctx.runWholeLife('cedar');
  await ctx.client.imps.remove({ name: 'cedar' });

  await waitFor(async () => {
    const points = await ctx.listPoints();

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
      'imp.events.dropped': [{ ev: 'unknown' }],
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
});

test('it writes a span for each kind of life change, with a child for each step', async () => {
  startStubCollector();

  const ctx = await setupTest();

  await ctx.runWholeLife('cedar');

  await waitFor(() => {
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
      { name: 'imp.restore', imp: 'cedar', steps: ['stage', 'halt', 'swap'] },
      { name: 'imp.boot', imp: 'cedar', steps: ['configure', 'instanceStart'] },
    ]);
  });
});

test('it counts each decision about host memory', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');
  startStubCollector();

  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'cedar' });
  await createReadyImp(ctx.client, { name: 'hazel' });

  ctx.advance(60_000);

  await createReadyImp(ctx.client, { name: 'maple' });

  await expect(createReadyImp(ctx.client, { name: 'rowan', memoryMib: 4096 })).rejects.toThrow();

  await waitFor(async () => {
    const points = await ctx.readPoints('imp.governor.decisions');

    expect(points).toStrictEqual([
      { attributes: { decision: 'admitted' }, value: 3 },
      { attributes: { decision: 'slept' }, value: 1 },
      { attributes: { decision: 'refused' }, value: 1 },
    ]);
  });
});

test('it exports the sleeps of the last stop', async () => {
  startStubCollector();

  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'cedar' });
  await createReadyImp(ctx.client, { name: 'hazel' });

  const stopped = await ctx.impd.shutdown({ sleepImps: true });
  const before = await ctx.readTransitions();

  await ctx.restartImpd();

  await waitFor(async () => {
    const after = await ctx.readTransitions();

    const sleeps = spanExporter.getFinishedSpans().filter((span) => span.name === 'imp.sleep');

    expect({
      isDone: stopped.isDone,
      before,
      after,
      sleeps: sleeps.map((span) => span.attributes['imp.name']),
    }).toStrictEqual({
      isDone: true,
      before: { created: 2, booted: 2 },
      after: { created: 2, booted: 2, slept: 2 },
      sleeps: expect.toIncludeSameMembers(['cedar', 'hazel']),
    });
  });
});

test("it keeps an imp's totals over a restart of impd", async () => {
  startStubCollector();

  const ctx = await setupTest();

  // what an earlier VM on the same tap received
  ctx.traffic.rxBytes = 9000;

  await createReadyImp(ctx.client, { name: 'cedar' });

  await ctx.tickers.fire('telemetry.resources');

  ctx.advance(5000);

  ctx.traffic.rxBytes = 9100;

  await ctx.tickers.fire('telemetry.resources');

  // the imp goes on while impd is down
  ctx.traffic.rxBytes = 9700;

  await ctx.restartImpd();
  await ctx.tickers.fire('telemetry.resources');

  ctx.advance(5000);

  ctx.traffic.rxBytes = 9750;

  await ctx.tickers.fire('telemetry.resources');

  const imp = await ctx.client.imps.get({ name: 'cedar' });
  const exported = await ctx.readPoints('imp.network.io');

  expect({ total: imp.resources?.sample?.netRxBytes, exported }).toStrictEqual({
    total: 750,
    exported: [
      { attributes: { direction: 'rx' }, value: 150 },
      { attributes: { direction: 'tx' }, value: 0 },
    ],
  });
});

test("it goes on after an event that it can't read", async () => {
  startStubCollector();

  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'cedar' });

  await ctx.addUnreadableEvent();
  await ctx.client.imps.sleep({ name: 'cedar' });

  await waitFor(async () => {
    const transitions = await ctx.readTransitions();
    const dropped = await ctx.readPoints('imp.events.dropped');

    expect({ transitions, dropped }).toStrictEqual({
      transitions: { created: 1, booted: 1, slept: 1 },
      dropped: [{ attributes: { ev: 'unknown' }, value: 1 }],
    });
  });
});

test('it starts at the end of a log that was cut', async () => {
  startStubCollector();

  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'cedar' });

  await ctx.impd.shutdown({ sleepImps: true });

  // past every event, the sleep that nothing has exported among them
  await ctx.db
    .transaction()
    .execute((trx) => pruneEvents(trx, ctx.now() + 30 * 24 * 60 * 60 * 1000));

  await ctx.restartImpd();
  await ctx.client.imps.wake({ name: 'cedar' });

  await waitFor(async () => {
    const transitions = await ctx.readTransitions();

    expect(transitions).toStrictEqual({ created: 1, booted: 1, woke: 1 });
  });
});

test('it leaves out what happened while no endpoint was set', async () => {
  const collector = startStubCollector();

  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'cedar' });

  await waitFor(async () => {
    const transitions = await ctx.readTransitions();

    expect(transitions).toStrictEqual({ created: 1, booted: 1 });
  });

  collector.turnOff();

  await ctx.restartImpd();
  await ctx.client.imps.sleep({ name: 'cedar' });

  collector.turnOn();

  await ctx.restartImpd();
  await ctx.client.imps.wake({ name: 'cedar' });

  await waitFor(async () => {
    const transitions = await ctx.readTransitions();

    expect(transitions).toStrictEqual({ created: 1, booted: 1, woke: 1 });
  });
});

test('it shows what an imp uses while no endpoint is set', async () => {
  updateEnv('OTEL_EXPORTER_OTLP_ENDPOINT', undefined);

  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'cedar' });

  await ctx.tickers.fire('telemetry.resources');

  ctx.advance(5000);

  await ctx.tickers.fire('telemetry.resources');

  const imp = await ctx.client.imps.get({ name: 'cedar' });

  expect(imp.resources).toStrictEqual({
    wakeCount: 0,
    awakeMs: 5000,
    sample: {
      measuredAt: new Date(ctx.now()),
      cpuPercent: 0,
      cpuThrottledMs: 0,
      netRxBytes: 0,
      netTxBytes: 0,
    },
  });
});
