import { expect, mock, test } from 'bun:test';
import { setImmediate } from 'node:timers/promises';
import { toTagged } from '@zgeoff/std';
import type { Holder } from '../../core/files/types';
import type { FilesID, ImpID } from '../../core/tables/types';
import type { Imp } from '../../core/write-imp/imp';
import { createWatchdog } from './create-watchdog';
import type { WatchdogSettings } from './read-watchdog-config';
import { createLogRecorder } from './test-utils/create-log-recorder';
import type { HeldImp } from './types';

type Deps = Parameters<typeof createWatchdog>[0];

function setupTest(settings: WatchdogSettings) {
  const imp = { id: toTagged<ImpID>('cedar-id'), name: 'cedar', vmId: 'first' };
  const clock = { nowMs: 0 };
  const recorder = createLogRecorder();
  const probeAgent = mock<Deps['probeAgent']>(() => Promise.resolve(false));
  const restartedAt: number[] = [];

  const restart = mock<HeldImp['restart']>(() => {
    restartedAt.push(clock.nowMs);

    return Promise.resolve();
  });

  const capture = mock<HeldImp['capture']>(() =>
    Promise.resolve({
      id: toTagged<FilesID>('watchdog-one'),
      memoryID: toTagged<FilesID>('memory-one'),
    }),
  );

  // finds the imp free, on the VM that fell silent
  const tryWithRunning = mock<Deps['tryWithRunning']>((_id, work) =>
    work({ ...imp, capture, restart }),
  );

  const probeHeld = mock<Deps['probeHeld']>(() => false);
  const probeKernelFault = mock<Deps['probeKernelFault']>(() => false);

  const watchdog = createWatchdog({
    settings,
    now: () => clock.nowMs,
    log: recorder.log,
    probeAgent,
    probeHeld,
    probeKernelFault,
    tryWithRunning,
    imps: { listImps: () => Promise.resolve([]), followImps: () => () => {} },
    stopping: new AbortController().signal,
    readViewImps: () => Promise.resolve([]),
    holds: { buildHolder: (key) => toTagged<Holder>(`watchdog:${key}`) },
    files: {
      listFiles: () => Promise.resolve([]),
      dropFiles: () => Promise.resolve(),
      dropUnlistedFiles: () => Promise.resolve(),
    },
    transact: () => Promise.resolve(),
  });

  const followSilenceAt = async (nowMs: number) => {
    clock.nowMs = nowMs;

    watchdog.follow(imp, { kind: 'silent' });

    await watchdog.settle();
  };

  const readFields = async (seen: Pick<Imp, 'state' | 'vmID'>) => {
    const fields = await watchdog.impFields.read([{ id: imp.id, ...seen }]);

    return fields.get(imp.id);
  };

  return {
    ...recorder,
    imp,
    clock,
    watchdog,
    probeAgent,
    probeHeld,
    probeKernelFault,
    capture,
    restart,
    restartedAt,
    tryWithRunning,
    followSilenceAt,
    readFields,
  };
}

test.each([
  { hasFault: true, value: 1 },
  { hasFault: false, value: 0 },
])('it gives $value for imp.host.reboot_needed when a kernel fault is $hasFault', (row) => {
  const ctx = setupTest({ watchdogTimeoutS: 60, watchdogAction: 'report' });

  ctx.probeKernelFault.mockReturnValue(row.hasFault);

  expect(ctx.watchdog.listGauges()).toStrictEqual([
    { metric: 'imp.host.reboot_needed', value: row.value, labels: {} },
  ]);
});

test('it reports a silent guest once, after a longer ping', async () => {
  const ctx = setupTest({ watchdogTimeoutS: 60, watchdogAction: 'report' });
  const ping = Promise.withResolvers<boolean>();

  ctx.probeAgent.mockReturnValueOnce(ping.promise);

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(59_999);

  const looking = ctx.followSilenceAt(60_000);

  // gives a report that doesn't wait for the ping its chance
  await setImmediate();

  // the line gives the time at which the ping failed
  ctx.clock.nowMs = 65_000;

  ping.resolve(false);

  await looking;

  await ctx.followSilenceAt(66_000);

  const fields = await ctx.readFields({ state: 'running', vmID: 'first' });

  expect(ctx.probeAgent.mock.calls[0]).toStrictEqual(['first', 5000]);
  expect(fields).toStrictEqual({ agentSilentSince: new Date(0) });
  expect(ctx.restart).not.toHaveBeenCalled();

  expect(ctx.lines).toStrictEqual([
    'WARNING cedar: the agent has not answered for 65s; its VM still runs (watchdog: report)',
  ]);
});

test('it reports nothing when the guest answers the longer ping', async () => {
  const ctx = setupTest({ watchdogTimeoutS: 60, watchdogAction: 'restart' });

  ctx.probeAgent.mockResolvedValue(true);

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);

  expect(ctx.lines).toStrictEqual([]);
  expect(ctx.restart).not.toHaveBeenCalled();
});

test('it pings once for a look that arrives as the ping goes out', async () => {
  const ctx = setupTest({ watchdogTimeoutS: 60, watchdogAction: 'report' });

  ctx.probeAgent.mockImplementationOnce(() => {
    ctx.watchdog.follow(ctx.imp, { kind: 'silent' });

    return Promise.resolve(false);
  });

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);

  expect(ctx.probeAgent).toHaveBeenCalledOnce();
});

test('it restarts a guest as soon as its wait is over', async () => {
  const ctx = setupTest({ watchdogTimeoutS: 10, watchdogAction: 'restart' });

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(10_000);
  await ctx.followSilenceAt(10_001);
  await ctx.followSilenceAt(69_999);
  await ctx.followSilenceAt(70_000);
  await ctx.followSilenceAt(70_001);
  await ctx.followSilenceAt(189_999);
  await ctx.followSilenceAt(190_000);

  expect(ctx.restartedAt).toStrictEqual([10_000, 70_000, 190_000]);
});

test('it keeps no memory under restart', async () => {
  const ctx = setupTest({ watchdogTimeoutS: 60, watchdogAction: 'restart' });

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);

  expect(ctx.probeAgent.mock.calls).toStrictEqual([
    ['first', 5000],
    ['first', 1000],
  ]);

  expect(ctx.capture).not.toHaveBeenCalled();
  expect(ctx.restart).toHaveBeenCalledOnce();
});

test('it keeps the memory before the restart under snapshot', async () => {
  const ctx = setupTest({ watchdogTimeoutS: 60, watchdogAction: 'snapshot' });

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);

  expect(ctx.capture.mock.calls).toStrictEqual([
    [{ holder: toTagged<Holder>('watchdog:cedar-id') }],
  ]);

  expect(ctx.capture).toHaveBeenCalledBefore(ctx.restart);

  expect(ctx.lines).toStrictEqual([
    'WARNING cedar: the agent has not answered for 60s; its VM still runs (watchdog: snapshot)',
    'INFO cedar: the watchdog kept its disk as watchdog-one and its memory as memory-one',
  ]);
});

test('it restarts a guest whose memory it could not keep', async () => {
  const ctx = setupTest({ watchdogTimeoutS: 60, watchdogAction: 'snapshot' });

  ctx.capture.mockRejectedValue(new Error('no room'));

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);

  expect(ctx.restart).toHaveBeenCalledOnce();

  expect(ctx.lines).toStrictEqual([
    'WARNING cedar: the agent has not answered for 60s; its VM still runs (watchdog: snapshot)',
    'WARNING cedar: the watchdog failed to keep its memory: no room',
  ]);
});

test('it stands down when the guest answers once the imp is held', async () => {
  const ctx = setupTest({ watchdogTimeoutS: 60, watchdogAction: 'restart' });

  ctx.probeAgent.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);

  const fields = await ctx.readFields({ state: 'running', vmID: 'first' });

  expect(ctx.restart).not.toHaveBeenCalled();
  expect(fields).toStrictEqual({});

  expect(ctx.lines).toStrictEqual([
    'WARNING cedar: the agent has not answered for 60s; its VM still runs (watchdog: restart)',
    'INFO cedar: its agent answers again; the watchdog stands down',
  ]);
});

test('it leaves alone a VM that replaced the silent one', async () => {
  const ctx = setupTest({ watchdogTimeoutS: 60, watchdogAction: 'restart' });

  ctx.tryWithRunning.mockImplementation((_id, work) =>
    work({ ...ctx.imp, vmId: 'second', capture: ctx.capture, restart: ctx.restart }),
  );

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);

  expect(ctx.restart).not.toHaveBeenCalled();
});

test('it starts to count again for an imp that somebody held', async () => {
  const ctx = setupTest({ watchdogTimeoutS: 60, watchdogAction: 'restart' });

  ctx.tryWithRunning.mockResolvedValueOnce(false);

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);
  await ctx.followSilenceAt(62_000);
  await ctx.followSilenceAt(121_999);
  await ctx.followSilenceAt(122_000);

  expect(ctx.restartedAt).toStrictEqual([122_000]);
});

test.each([
  { title: 'before the ping', held: [true] },
  { title: 'during the ping', held: [false, true] },
])('it starts to count again for an imp that somebody took $title', async (row) => {
  const ctx = setupTest({ watchdogTimeoutS: 60, watchdogAction: 'report' });

  await ctx.followSilenceAt(0);

  const answers = [...row.held];

  ctx.probeHeld.mockImplementation(() => answers.shift() ?? false);

  await ctx.followSilenceAt(60_000);
  await ctx.followSilenceAt(61_000);
  await ctx.followSilenceAt(120_999);

  const early = [...ctx.lines];

  await ctx.followSilenceAt(121_000);

  // 60 s since the look after the one that found it held
  expect([early, ctx.lines]).toStrictEqual([
    [],
    ['WARNING cedar: the agent has not answered for 60s; its VM still runs (watchdog: report)'],
  ]);
});

test('it logs why a restart failed', async () => {
  const ctx = setupTest({ watchdogTimeoutS: 60, watchdogAction: 'restart' });

  ctx.restart.mockRejectedValue(new Error('no memory'));

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);

  expect(ctx.lines).toStrictEqual([
    'WARNING cedar: the agent has not answered for 60s; its VM still runs (watchdog: restart)',
    'WARNING cedar: the watchdog restart failed: no memory',
  ]);
});

test.each(['answered', 'skipped'] as const)(
  'it counts a silence from zero after a look that was %s',
  async (kind) => {
    const ctx = setupTest({ watchdogTimeoutS: 60, watchdogAction: 'restart' });

    await ctx.followSilenceAt(0);

    ctx.watchdog.follow(ctx.imp, { kind });

    await ctx.followSilenceAt(50_000);
    await ctx.followSilenceAt(109_999);

    expect(ctx.restart).not.toHaveBeenCalled();
  },
);

test.each([
  { title: 'an imp that sleeps', state: 'sleeping', vmID: 'first' },
  { title: 'another VM', state: 'running', vmID: 'second' },
] as const)('it shows no silence on $title', async (row) => {
  const ctx = setupTest({ watchdogTimeoutS: 60, watchdogAction: 'report' });

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);

  const fields = await ctx.readFields({ state: row.state, vmID: row.vmID });

  expect(fields).toStrictEqual({});
});
