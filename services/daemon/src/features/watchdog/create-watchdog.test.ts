import { expect, mock, test } from 'bun:test';
import { createWatchdog } from './create-watchdog';
import type { WatchdogSettings } from './read-watchdog-config';
import { createLogRecorder } from './test-utils/create-log-recorder';
import type { Recovery } from './types';

type Deps = Parameters<typeof createWatchdog>[0];

function setupTest(action: WatchdogSettings['watchdogAction']) {
  const imp = { id: 'cedar-id', name: 'cedar', vmId: 'first' };
  const clock = { nowMs: 0 };
  const recorder = createLogRecorder();
  const probeAgent = mock<Deps['probeAgent']>(() => Promise.resolve(false));
  const restartedAt: number[] = [];

  const restart = mock<(action: Recovery) => Promise<void>>(() => {
    restartedAt.push(clock.nowMs);

    return Promise.resolve();
  });

  // the imp as whoever takes its turn finds it; null for one that somebody else has
  const turn: { held: { readonly name: string; readonly vmId: string | null } | null } = {
    held: imp,
  };

  const watchdog = createWatchdog({
    settings: { watchdogTimeoutS: 60, watchdogAction: action },
    now: () => clock.nowMs,
    log: recorder.log,
    probeAgent,
    tryWithRunning: (_id, work) =>
      turn.held === null ? Promise.resolve(false) : work({ ...turn.held, restart }),
  });

  const followSilenceAt = async (nowMs: number) => {
    clock.nowMs = nowMs;

    watchdog.follow(imp, { kind: 'silent' });

    await watchdog.settle();
  };

  return { ...recorder, imp, watchdog, probeAgent, restart, restartedAt, turn, followSilenceAt };
}

test('it reports a silent guest once, after a longer ping', async () => {
  const ctx = setupTest('report');

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(59_999);
  await ctx.followSilenceAt(60_000);
  await ctx.followSilenceAt(62_000);

  const fields = ctx.watchdog.impFields.present({
    id: ctx.imp.id,
    state: 'running',
    vmID: 'first',
  });

  expect(ctx.probeAgent.mock.calls[0]).toStrictEqual(['first', 5000]);
  expect(fields).toStrictEqual({ agentSilentSince: new Date(0) });
  expect(ctx.restart).not.toHaveBeenCalled();

  expect(ctx.lines).toStrictEqual([
    'WARNING cedar: the agent has not answered for 60s; its VM still runs (watchdog: report)',
  ]);
});

test('it reports nothing when the guest answers the longer ping', async () => {
  const ctx = setupTest('restart');

  ctx.probeAgent.mockResolvedValue(true);

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);

  expect(ctx.lines).toStrictEqual([]);
  expect(ctx.restart).not.toHaveBeenCalled();
});

test('it restarts a guest as soon as its wait is over', async () => {
  const ctx = setupTest('restart');

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);
  await ctx.followSilenceAt(60_001);
  await ctx.followSilenceAt(120_001);
  await ctx.followSilenceAt(120_002);
  await ctx.followSilenceAt(180_002);
  await ctx.followSilenceAt(240_000);
  await ctx.followSilenceAt(240_001);

  expect(ctx.restartedAt).toStrictEqual([60_000, 120_001, 240_001]);
});

test.each(['restart', 'snapshot'] as const)(
  'it passes the action %s on to the restart',
  async (action) => {
    const ctx = setupTest(action);

    await ctx.followSilenceAt(0);
    await ctx.followSilenceAt(60_000);

    expect(ctx.probeAgent.mock.calls).toStrictEqual([
      ['first', 5000],
      ['first', 1000],
    ]);

    expect(ctx.restart.mock.calls).toStrictEqual([[action]]);
  },
);

test('it stands down when the guest answers once the imp is held', async () => {
  const ctx = setupTest('restart');

  ctx.probeAgent.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);

  expect(ctx.restart).not.toHaveBeenCalled();
  expect(ctx.lines.at(-1)).toBe('INFO cedar: its agent answers again; the watchdog stands down');
});

test('it leaves alone a VM that replaced the silent one', async () => {
  const ctx = setupTest('restart');

  ctx.turn.held = { ...ctx.imp, vmId: 'second' };

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);

  expect(ctx.restart).not.toHaveBeenCalled();
});

test('it tries again at the next look when somebody has the imp', async () => {
  const ctx = setupTest('restart');

  ctx.turn.held = null;

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);

  ctx.turn.held = ctx.imp;

  await ctx.followSilenceAt(62_000);

  expect(ctx.restartedAt).toStrictEqual([62_000]);
});

test('it logs why a restart failed', async () => {
  const ctx = setupTest('restart');

  ctx.restart.mockRejectedValue(new Error('no memory'));

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);

  expect(ctx.lines.at(-1)).toBe('WARNING cedar: the watchdog restart failed: no memory');
});

test.each(['answered', 'skipped'] as const)(
  'it counts a silence from zero after a look that was %s',
  async (kind) => {
    const ctx = setupTest('restart');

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
  const ctx = setupTest('report');

  await ctx.followSilenceAt(0);
  await ctx.followSilenceAt(60_000);

  const fields = ctx.watchdog.impFields.present({
    id: ctx.imp.id,
    state: row.state,
    vmID: row.vmID,
  });

  expect(fields).toStrictEqual({});
});
