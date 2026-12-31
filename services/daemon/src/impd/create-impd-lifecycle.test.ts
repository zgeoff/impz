import { expect, mock, test } from 'bun:test';
import { buildStubTickerTimer } from '@impz/testing/stand-in/platform/build-stub-ticker-timer';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { buildHealth } from '../api/build-health';
import { captureImpdLogs } from '../test-utils/platform/capture-impd-logs';
import { createImpdLifecycle } from './create-impd-lifecycle';
import { IMPD_STARTUP_STEPS } from './impd-startup-steps';

function setupTest() {
  const clock = createFakeClock();
  const logs = captureImpdLogs();
  const timers = buildStubTickerTimer();
  const lifecycle = createImpdLifecycle({ clock, tickerTimer: timers.timer });

  const begin = () => {
    for (const step of IMPD_STARTUP_STEPS) {
      lifecycle.begin(step);
    }
  };

  return { clock, lifecycle, logs, timers, begin };
}

test('it runs each phase in registration order and closes successful opens in reverse on failure', async () => {
  const ctx = setupTest();
  const calls: string[] = [];

  const record = (step: string) => {
    calls.push(step);

    return Promise.resolve();
  };

  const parts = ['orchard', 'plum'].map((name) => ({
    name,
    beforeImps: () => record(`before ${name}`),
    afterImps: () => record(`after ${name}`),
    open: async () => {
      await record(`open ${name}`);

      return () => record(`close ${name}`);
    },
  }));

  const late = { name: 'soil', open: () => Promise.reject(new Error('bind failed')) };

  ctx.lifecycle.stopping.addEventListener('abort', () => {
    calls.push('stopping');
  });

  const starting = ctx.lifecycle.start(async () => {
    ctx.begin();

    await ctx.lifecycle.runPhase('beforeImps', parts);
    await ctx.lifecycle.runPhase('afterImps', parts);
    await ctx.lifecycle.runPhase('open', [...parts, late]);
  });

  await expect(starting).rejects.toThrow('bind failed');

  expect(calls).toStrictEqual([
    'before orchard',
    'before plum',
    'after orchard',
    'after plum',
    'open orchard',
    'open plum',
    'stopping',
    'close plum',
    'close orchard',
  ]);
});

test('it names a waiting part every ten seconds and removes the timer after it opens', async () => {
  const ctx = setupTest();
  const gate = Promise.withResolvers<() => Promise<void>>();
  const opened = ctx.lifecycle.runPhase('open', [{ name: 'window', open: () => gate.promise }]);

  ctx.clock.advance(10_000);
  ctx.clock.advance(10_000);
  gate.resolve(() => Promise.resolve());

  await opened;

  ctx.clock.advance(10_000);

  expect(ctx.logs).toStrictEqual([
    'INFO impd.imps waiting for window in open',
    'INFO impd.imps waiting for window in open',
  ]);

  expect(ctx.clock.countPending()).toBe(0);

  await ctx.lifecycle.stop({ sleepImps: false });
});

test('it stays unready until the last part opens', async () => {
  const ctx = setupTest();
  const gate = Promise.withResolvers<() => Promise<void>>();
  const parts = [{ name: 'window', open: () => gate.promise }];

  const started = ctx.lifecycle.start(() => {
    ctx.begin();

    return ctx.lifecycle.runPhase('open', parts);
  });

  const ready = ctx.lifecycle.isReady(true);

  gate.resolve(() => Promise.resolve());

  await started;

  await ctx.lifecycle.stop({ sleepImps: false });

  expect(ready).toBe(false);
});

test.each([
  { image: true, part: false, ready: false },
  { image: false, part: true, ready: false },
  { image: true, part: true, ready: true },
])('it combines image readiness $image and part readiness $part after startup', async (example) => {
  const ctx = setupTest();

  const parts = [
    { name: 'clock', isReady: () => true },
    { name: 'window', isReady: () => example.part },
  ];

  await ctx.lifecycle.start(() => {
    ctx.begin();

    return ctx.lifecycle.runPhase('open', parts);
  });

  const health = buildHealth(parts, ctx.lifecycle.isReady(example.image), {
    rebootReason: null,
    storage: [],
  });

  await ctx.lifecycle.stop({ sleepImps: false });

  expect(health.ready).toBe(example.ready);
});

test('it stays unready after shutdown', async () => {
  const ctx = setupTest();

  await ctx.lifecycle.start(() => {
    ctx.begin();

    return Promise.resolve();
  });

  await ctx.lifecycle.stop({ sleepImps: false });

  const ready = ctx.lifecycle.isReady(true);

  expect(ready).toBe(false);
});

test('it drains an active part loop exactly once before closing the part', async () => {
  const ctx = setupTest();
  const gate = Promise.withResolvers<void>();
  const close = mock(() => Promise.resolve());

  const parts = [
    {
      name: 'harvest',
      open: () => Promise.resolve(close),
      loops: [{ name: 'tend', everyMs: 200, run: () => gate.promise }],
    },
  ];

  await ctx.lifecycle.start(async () => {
    ctx.begin();

    await ctx.lifecycle.runPhase('open', parts);

    ctx.lifecycle.startLoops(parts);
  });

  const running = ctx.timers.fire('harvest.tend');
  const first = ctx.lifecycle.stop({ sleepImps: false });
  const second = ctx.lifecycle.stop({ sleepImps: true });

  await waitFor(() => {
    expect(ctx.lifecycle.stopping.aborted).toBeTrue();
  });

  const before = close.mock.calls.length;

  gate.resolve();

  const ended = await Promise.all([first, second, running]);

  expect({
    before,
    closed: close.mock.calls.length,
    done: ended[0].isDone,
    same: ended[0] === ended[1],
    timers: ctx.timers.readDelays(),
  }).toStrictEqual({ before: 0, closed: 1, done: true, same: true, timers: {} });
});

test.each(['sleep', 'lifecycle'])(
  'it ignores a failed closer named %s when reporting sleep completion',
  async (name) => {
    const ctx = setupTest();
    const close = () => Promise.reject(new Error(`closed during start: ${name}`));

    await ctx.lifecycle.runPhase('open', [{ name, open: () => Promise.resolve(close) }]);

    const result = await ctx.lifecycle.stop({ sleepImps: true });

    expect(result).toStrictEqual({ steps: [{ step: name, outcome: 'failed' }], isDone: true });
  },
);
