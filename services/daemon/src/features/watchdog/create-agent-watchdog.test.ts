import { expect, mock, test } from 'bun:test';
import { createAgentWatchdog } from './create-agent-watchdog';
import { createLogRecorder } from './test-utils/create-log-recorder';

function setupTest() {
  const clock = { nowMs: 0 };
  const recorder = createLogRecorder();

  return {
    clock,
    logs: recorder.lines,
    deps: {
      now: () => clock.nowMs,
      log: recorder.log,
    },
  };
}

test('it reports a silent agent once, past the timeout and a failed ping', async () => {
  const ctx = setupTest();
  const imp = { id: 'dev-id', name: 'dev', vmID: 'first' };
  const recover = mock(() => Promise.resolve(true));

  const watchdog = createAgentWatchdog({
    ...ctx.deps,
    confirmSilent: () => Promise.resolve(true),
    recover,
    timeoutMs: 60_000,
    action: 'report',
  });

  watchdog.observe(imp, false);

  ctx.clock.nowMs = 60_000;

  watchdog.observe(imp, false);

  await watchdog.settle();

  ctx.clock.nowMs = 62_000;

  watchdog.observe(imp, false);

  await watchdog.settle();

  expect(watchdog.readSilentSince(imp)).toStrictEqual(new Date(0));
  expect(watchdog.readSilentSince({ ...imp, vmID: 'another' })).toBeNull();

  expect(ctx.logs).toStrictEqual([
    'WARNING dev: the agent has not answered for 60s; its VM still runs (watchdog: report)',
  ]);

  expect(recover).not.toHaveBeenCalled();
});

test('it logs a check that fails, and checks again on the next silent ping', async () => {
  const ctx = setupTest();
  const imp = { id: 'dev-id', name: 'dev', vmID: 'first' };
  const recover = mock(() => Promise.reject(new Error('the database is locked')));

  const watchdog = createAgentWatchdog({
    ...ctx.deps,
    confirmSilent: () => Promise.resolve(true),
    recover,
    timeoutMs: 0,
    action: 'restart',
  });

  watchdog.observe(imp, false);

  await watchdog.settle();

  watchdog.observe(imp, false);

  await watchdog.settle();

  expect(recover).toHaveBeenCalledTimes(2);

  expect(ctx.logs).toStrictEqual([
    'WARNING dev: the agent has not answered for 0s; its VM still runs (watchdog: restart)',
    'WARNING dev: the watchdog check failed: the database is locked',
    'WARNING dev: the watchdog check failed: the database is locked',
  ]);
});

test('it reports no silence before the timeout', async () => {
  const ctx = setupTest();
  const imp = { id: 'dev-id', name: 'dev', vmID: 'first' };

  const watchdog = createAgentWatchdog({
    ...ctx.deps,
    confirmSilent: () => Promise.resolve(true),
    recover: () => Promise.resolve(true),
    timeoutMs: 60_000,
    action: 'report',
  });

  watchdog.observe(imp, false);

  ctx.clock.nowMs = 59_999;

  watchdog.observe(imp, false);

  await watchdog.settle();

  expect(watchdog.readSilentSince(imp)).toBeNull();
  expect(ctx.logs).toStrictEqual([]);
});

test('it reports no silence for an agent that answers the longer ping', async () => {
  const ctx = setupTest();
  const imp = { id: 'dev-id', name: 'dev', vmID: 'first' };

  const watchdog = createAgentWatchdog({
    ...ctx.deps,
    confirmSilent: () => Promise.resolve(false),
    recover: () => Promise.resolve(true),
    timeoutMs: 60_000,
    action: 'report',
  });

  watchdog.observe(imp, false);

  ctx.clock.nowMs = 61_000;

  watchdog.observe(imp, false);

  await watchdog.settle();

  expect(watchdog.readSilentSince(imp)).toBeNull();
  expect(ctx.logs).toStrictEqual([]);
});

test('it ends a reported silence and logs it when the idle loop gets an answer again', async () => {
  const ctx = setupTest();
  const imp = { id: 'dev-id', name: 'dev', vmID: 'first' };

  const watchdog = createAgentWatchdog({
    ...ctx.deps,
    confirmSilent: () => Promise.resolve(true),
    recover: () => Promise.resolve(true),
    timeoutMs: 60_000,
    action: 'report',
  });

  watchdog.observe(imp, false);

  ctx.clock.nowMs = 61_000;

  watchdog.observe(imp, false);

  await watchdog.settle();

  ctx.clock.nowMs = 62_000;

  watchdog.observe(imp, true);

  expect(watchdog.readSilentSince(imp)).toBeNull();
  expect(ctx.logs.at(-1)).toBe('INFO dev: the agent answers again');
});

test('it backs off restarts, then stops at three an hour', async () => {
  const ctx = setupTest();
  const imp = { id: 'dev-id', name: 'dev', vmID: 'first' };
  const recoveredAt: number[] = [];

  const watchdog = createAgentWatchdog({
    ...ctx.deps,
    confirmSilent: () => Promise.resolve(true),
    recover: () => {
      recoveredAt.push(ctx.clock.nowMs);

      return Promise.resolve(true);
    },
    timeoutMs: 60_000,
    action: 'restart',
  });

  const passSilence = async (durationMs: number) => {
    watchdog.observe(imp, false);

    ctx.clock.nowMs += durationMs;

    watchdog.observe(imp, false);

    await watchdog.settle();
  };

  await passSilence(60_000);
  await passSilence(30_000);
  await passSilence(30_000);
  await passSilence(120_000);
  await passSilence(200_000);
  await passSilence(60_000);

  expect(recoveredAt).toStrictEqual([60_000, 120_000, 240_000]);

  expect(ctx.logs.filter((line) => line.includes('it only reports now'))).toStrictEqual([
    'INFO dev: the watchdog recovered it 3 times this hour; it only reports now',
  ]);
});

test('it counts from zero again after a restart that another operation held off', async () => {
  const ctx = setupTest();
  const imp = { id: 'dev-id', name: 'dev', vmID: 'first' };
  const recover = mock(() => Promise.resolve(true)).mockResolvedValueOnce(false);

  const watchdog = createAgentWatchdog({
    ...ctx.deps,
    confirmSilent: () => Promise.resolve(true),
    recover,
    timeoutMs: 60_000,
    action: 'restart',
  });

  watchdog.observe(imp, false);

  ctx.clock.nowMs = 60_000;

  watchdog.observe(imp, false);

  await watchdog.settle();

  ctx.clock.nowMs = 62_000;

  watchdog.observe(imp, false);

  ctx.clock.nowMs = 121_999;

  watchdog.observe(imp, false);

  await watchdog.settle();

  expect(recover).toHaveBeenCalledOnce();
  expect(watchdog.readSilentSince(imp)).toBeNull();
});

test('it starts the silence of an imp that is held or gone over', async () => {
  const ctx = setupTest();
  const imp = { id: 'dev-id', name: 'dev', vmID: 'first' };

  const watchdog = createAgentWatchdog({
    ...ctx.deps,
    confirmSilent: () => Promise.resolve(true),
    recover: () => Promise.resolve(true),
    timeoutMs: 60_000,
    action: 'report',
  });

  watchdog.observe(imp, false);

  ctx.clock.nowMs = 50_000;

  watchdog.forget(imp.id);
  watchdog.observe(imp, false);

  ctx.clock.nowMs = 70_000;

  watchdog.observe(imp, false);

  await watchdog.settle();

  expect(watchdog.readSilentSince(imp)).toBeNull();
  expect(ctx.logs).toStrictEqual([]);
});

test('it discards a pending confirmation when a VM is skipped', async () => {
  const ctx = setupTest();
  const imp = { id: 'birch-id', name: 'birch', vmID: 'first' };
  const confirmation = Promise.withResolvers<boolean>();
  const recover = mock(() => Promise.resolve(true));

  const watchdog = createAgentWatchdog({
    ...ctx.deps,
    confirmSilent: () => confirmation.promise,
    recover,
    timeoutMs: 0,
    action: 'restart',
  });

  watchdog.observe(imp, false);
  watchdog.forget(imp.id);
  watchdog.observe(imp, false);
  confirmation.resolve(true);

  await watchdog.settle();

  expect(recover).not.toHaveBeenCalled();
  expect(watchdog.readSilentSince(imp)).toBeNull();
});

test('it discards a pending confirmation when a VM is replaced', async () => {
  const ctx = setupTest();
  const imp = { id: 'birch-id', name: 'birch', vmID: 'first' };
  const confirmation = Promise.withResolvers<boolean>();
  const recover = mock(() => Promise.resolve(true));

  const watchdog = createAgentWatchdog({
    ...ctx.deps,
    confirmSilent: () => confirmation.promise,
    recover,
    timeoutMs: 0,
    action: 'restart',
  });

  watchdog.observe(imp, false);
  watchdog.observe({ ...imp, vmID: 'second' }, false);
  confirmation.resolve(true);

  await watchdog.settle();

  expect(recover).not.toHaveBeenCalled();
  expect(watchdog.readSilentSince(imp)).toBeNull();
});
