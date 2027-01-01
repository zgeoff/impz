import { expect, mock, test } from 'bun:test';
import { createSamples } from './create-samples';
import type { PassListener, UsageReading } from './types';

function setupTest() {
  // each look moves the clock on by the time it takes
  const clock = { nowMs: 0, lookMs: 0 };

  const imps = new Map<string, { id: string; state: string; vmID: string }>();
  const usages = new Map<string, UsageReading>();

  const samples = createSamples({
    imps: {
      listImps: () => Promise.resolve([...imps.values()]),
      readUsage: (vmID) => {
        clock.nowMs += clock.lookMs;

        return Promise.resolve(usages.get(vmID) ?? null);
      },
    },
    nowMs: () => clock.nowMs,
  });

  const listener = mock<PassListener>();

  samples.followPasses(listener);

  return {
    clock,
    samples,
    listener,
    setImp: (id: string, state: string, vmID: string) => {
      imps.set(id, { id, state, vmID });
    },
    removeImp: (id: string) => {
      imps.delete(id);
    },
    setUsage: (vmID: string, usage: UsageReading) => {
      usages.set(vmID, usage);
    },
    stopVM: (vmID: string) => {
      usages.delete(vmID);
    },
  };
}

test('#runPass counts nothing at its first look at a VM, and shows its totals', async () => {
  const ctx = setupTest();

  ctx.clock.nowMs = 1000;

  ctx.setImp('cedar', 'running', 'v_1');
  ctx.setUsage('v_1', { cpuMs: 9000, throttledMs: 200, receivedBytes: 700, sentBytes: 70 });

  await ctx.samples.runPass();

  const sample = ctx.samples.findSample({ id: 'cedar', state: 'running', vmID: 'v_1' });

  expect({ passes: ctx.listener.mock.calls, sample }).toStrictEqual({
    passes: [[[]]],
    sample: {
      measuredAt: new Date(1000),
      cpuThrottledMs: 200,
      netRxBytes: 700,
      netTxBytes: 70,
    },
  });
});

test('#runPass counts what each VM used since its last look', async () => {
  const ctx = setupTest();

  ctx.setImp('cedar', 'running', 'v_1');
  ctx.setUsage('v_1', { cpuMs: 9000, throttledMs: 200, receivedBytes: 700, sentBytes: 70 });

  await ctx.samples.runPass();

  ctx.clock.nowMs = 5000;

  ctx.setUsage('v_1', { cpuMs: 11_500, throttledMs: 300, receivedBytes: 1700, sentBytes: 100 });

  await ctx.samples.runPass();

  const sample = ctx.samples.findSample({ id: 'cedar', state: 'running', vmID: 'v_1' });

  expect({ pass: ctx.listener.mock.lastCall, sample }).toStrictEqual({
    pass: [
      [
        {
          intervalMs: 5000,
          cpuPercent: 50,
          throttledMs: 100,
          receivedBytes: 1000,
          sentBytes: 30,
        },
      ],
    ],
    sample: {
      measuredAt: new Date(5000),
      cpuPercent: 50,
      cpuThrottledMs: 300,
      netRxBytes: 1700,
      netTxBytes: 100,
    },
  });
});

test('#runPass counts the whole value of a count that is lower than the last', async () => {
  const ctx = setupTest();

  ctx.setImp('cedar', 'running', 'v_1');
  ctx.setUsage('v_1', { cpuMs: 9000, throttledMs: 200, receivedBytes: 700, sentBytes: 70 });

  await ctx.samples.runPass();

  ctx.clock.nowMs = 5000;

  ctx.setUsage('v_1', { cpuMs: 500, throttledMs: 20, receivedBytes: 40, sentBytes: 4 });

  await ctx.samples.runPass();

  expect(ctx.listener).toHaveBeenLastCalledWith([
    { intervalMs: 5000, cpuPercent: 10, throttledMs: 20, receivedBytes: 40, sentBytes: 4 },
  ]);
});

test('#runPass adds nothing for a total that the pass before could not read', async () => {
  const ctx = setupTest();

  ctx.setImp('cedar', 'running', 'v_1');
  ctx.setUsage('v_1', { cpuMs: 0, throttledMs: null, receivedBytes: null, sentBytes: null });

  await ctx.samples.runPass();

  const before = ctx.samples.findSample({ id: 'cedar', state: 'running', vmID: 'v_1' });

  ctx.clock.nowMs = 5000;

  ctx.setUsage('v_1', { cpuMs: 0, throttledMs: 200, receivedBytes: 750, sentBytes: 75 });

  await ctx.samples.runPass();

  expect({ before, pass: ctx.listener.mock.lastCall }).toStrictEqual({
    before: { measuredAt: new Date(0), cpuThrottledMs: 0, netRxBytes: 0, netTxBytes: 0 },
    pass: [[{ intervalMs: 5000, cpuPercent: 0, throttledMs: 0, receivedBytes: 0, sentBytes: 0 }]],
  });
});

test('#runPass measures the CPU from when each look began, however long it took', async () => {
  const ctx = setupTest();

  ctx.setImp('cedar', 'running', 'v_1');
  ctx.setUsage('v_1', { cpuMs: 0, throttledMs: 0, receivedBytes: 0, sentBytes: 0 });

  ctx.clock.lookMs = 4000;

  await ctx.samples.runPass();

  ctx.clock.nowMs = 5000;
  ctx.clock.lookMs = 0;

  ctx.setUsage('v_1', { cpuMs: 5000, throttledMs: 0, receivedBytes: 0, sentBytes: 0 });

  await ctx.samples.runPass();

  expect(ctx.listener.mock.lastCall?.[0][0]?.cpuPercent).toBe(100);
});

test('#runPass starts again for an imp with another VM', async () => {
  const ctx = setupTest();

  ctx.setImp('cedar', 'running', 'v_1');
  ctx.setUsage('v_1', { cpuMs: 9000, throttledMs: 200, receivedBytes: 700, sentBytes: 70 });

  await ctx.samples.runPass();

  ctx.clock.nowMs = 5000;

  ctx.setImp('cedar', 'running', 'v_2');
  ctx.setUsage('v_2', { cpuMs: 10_000, throttledMs: 900, receivedBytes: 900, sentBytes: 90 });

  await ctx.samples.runPass();

  expect(ctx.listener).toHaveBeenLastCalledWith([]);
});

test('#runPass looks at no imp that does not run', async () => {
  const ctx = setupTest();

  ctx.setImp('cedar', 'stopped', 'v_1');
  ctx.setUsage('v_1', { cpuMs: 9000, throttledMs: 200, receivedBytes: 700, sentBytes: 70 });

  await ctx.samples.runPass();

  expect(ctx.samples.findSample({ id: 'cedar', state: 'running', vmID: 'v_1' })).toBeUndefined();
});

test('#findSample gives nothing for a VM that no pass has seen', async () => {
  const ctx = setupTest();

  ctx.setImp('cedar', 'running', 'v_1');
  ctx.setUsage('v_1', { cpuMs: 9000, throttledMs: 200, receivedBytes: 700, sentBytes: 70 });

  await ctx.samples.runPass();

  expect(ctx.samples.findSample({ id: 'cedar', state: 'running', vmID: 'v_2' })).toBeUndefined();
});

test('#findSample gives nothing for an imp that no longer runs but still has its VM', async () => {
  const ctx = setupTest();

  ctx.setImp('cedar', 'running', 'v_1');
  ctx.setUsage('v_1', { cpuMs: 9000, throttledMs: 200, receivedBytes: 700, sentBytes: 70 });

  await ctx.samples.runPass();

  const sample = ctx.samples.findSample({ id: 'cedar', state: 'error', vmID: 'v_1' });

  expect(sample).toBeUndefined();
});

test('#findSample gives nothing for a VM that is gone at the next look', async () => {
  const ctx = setupTest();

  ctx.setImp('cedar', 'running', 'v_1');
  ctx.setUsage('v_1', { cpuMs: 9000, throttledMs: 200, receivedBytes: 700, sentBytes: 70 });

  await ctx.samples.runPass();

  ctx.stopVM('v_1');

  await ctx.samples.runPass();

  expect(ctx.samples.findSample({ id: 'cedar', state: 'running', vmID: 'v_1' })).toBeUndefined();
});

test('#findSample gives nothing for an imp that has left the list', async () => {
  const ctx = setupTest();

  ctx.setImp('cedar', 'running', 'v_1');
  ctx.setUsage('v_1', { cpuMs: 9000, throttledMs: 200, receivedBytes: 700, sentBytes: 70 });

  await ctx.samples.runPass();

  ctx.removeImp('cedar');

  await ctx.samples.runPass();

  expect(ctx.samples.findSample({ id: 'cedar', state: 'running', vmID: 'v_1' })).toBeUndefined();
});

test('#followPasses stops calling a listener that has left', async () => {
  const ctx = setupTest();
  const listener = mock<PassListener>();
  const unfollow = ctx.samples.followPasses(listener);

  unfollow();

  await ctx.samples.runPass();

  expect(listener).not.toHaveBeenCalled();
});
