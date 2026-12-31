import { expect, mock, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { captureImpdLogs } from '../test-utils/platform/capture-impd-logs';
import { createImpdBackground, createWriteWork } from './create-write-work';
import { stopImpd } from './stop-impd';
import type { ImpdStopParts } from './stop-impd';

function setupTest() {
  const firstTicker = { stop: mock(() => Promise.resolve()) };
  const secondTicker = { stop: mock(() => Promise.resolve()) };
  const stopSsh = mock(() => Promise.resolve());

  const parts = {
    dbWrites: { stop: mock(() => Promise.resolve({ unfinished: [] })) },
    diskUsage: { stop: mock(() => {}) },
    tickers: [firstTicker, secondTicker],
    https: { stop: mock(() => Promise.resolve()) },
    tailnetNames: { stop: mock(() => Promise.resolve()) },
    broker: { stop: mock(() => Promise.resolve()) },
    egress: { stop: mock(() => {}) },
    closers: [{ name: 'ssh', close: stopSsh }],
    closeExecSessions: mock(() => {}),
    stopSessionLogs: mock(() => Promise.resolve()),
    publicMcp: { stop: mock(() => Promise.resolve()) },
    api: { stop: mock(() => Promise.resolve()) },
    imps: {
      stopAdmission: mock(() => {}),
      sleepAllImps: mock(() => Promise.resolve()),
      waitForLifecycle: mock(() => Promise.resolve()),
      guestNetwork: { waitForReleases: mock(() => Promise.resolve()) },
      bootTemplates: null,
      memoryWarm: {
        start: mock(() => {}),
        stop: mock(() => Promise.resolve()),
        stopAll: mock(() => Promise.resolve()),
      },
    },
    operations: { stop: mock(() => Promise.resolve()) },
    background: { stop: mock(() => Promise.resolve({ unfinished: [] })) },
    storage: { stop: mock(() => Promise.resolve()) },
    stopTelemetry: mock(() => Promise.resolve()),
    db: { destroy: mock(() => Promise.resolve()) },
  } satisfies ImpdStopParts;

  const logs = captureImpdLogs();

  return { parts, firstTicker, secondTicker, stopSsh, logs };
}

test('it stops every part in order, sleeps the imps, then closes the database', async () => {
  const ctx = setupTest();

  const result = await stopImpd(ctx.parts, { sleepImps: true });

  expect(result.steps).toStrictEqual([
    { step: 'db-writes', outcome: 'stopped' },
    { step: 'disk-usage', outcome: 'stopped' },
    { step: 'tickers', outcome: 'stopped' },
    { step: 'slots', outcome: 'stopped' },
    { step: 'ssh', outcome: 'stopped' },
    { step: 'broker', outcome: 'stopped' },
    { step: 'https', outcome: 'stopped' },
    { step: 'tailnet-names', outcome: 'stopped' },
    { step: 'public-mcp', outcome: 'stopped' },
    { step: 'api', outcome: 'stopped' },
    { step: 'exec-sessions', outcome: 'stopped' },
    { step: 'egress', outcome: 'stopped' },
    { step: 'sleep', outcome: 'stopped' },
    { step: 'templates', outcome: 'stopped' },
    { step: 'memory-warms', outcome: 'stopped' },
    { step: 'session-logs', outcome: 'stopped' },
    { step: 'operations', outcome: 'stopped' },
    { step: 'background', outcome: 'stopped' },
    { step: 'storage', outcome: 'stopped' },
    { step: 'database', outcome: 'stopped' },
    { step: 'telemetry', outcome: 'stopped' },
  ]);
});

test('it calls the stop of every part once, in order', async () => {
  const ctx = setupTest();

  await stopImpd(ctx.parts, { sleepImps: true });

  expect(ctx.parts.dbWrites.stop).toHaveBeenCalledOnce();
  expect(ctx.parts.diskUsage.stop).toHaveBeenCalledOnce();
  expect(ctx.firstTicker.stop).toHaveBeenCalledOnce();
  expect(ctx.secondTicker.stop).toHaveBeenCalledOnce();
  expect(ctx.parts.https.stop).toHaveBeenCalledOnce();
  expect(ctx.parts.tailnetNames.stop).toHaveBeenCalledOnce();
  expect(ctx.parts.broker.stop).toHaveBeenCalledOnce();
  expect(ctx.parts.egress.stop).toHaveBeenCalledOnce();
  expect(ctx.stopSsh).toHaveBeenCalledOnce();
  expect(ctx.parts.closeExecSessions).toHaveBeenCalledOnce();
  expect(ctx.parts.publicMcp.stop).toHaveBeenCalledOnce();
  expect(ctx.parts.api.stop).toHaveBeenCalledOnce();
  expect(ctx.parts.imps.sleepAllImps).toHaveBeenCalledOnce();
  expect(ctx.parts.imps.stopAdmission).toHaveBeenCalledBefore(ctx.parts.imps.waitForLifecycle);
  expect(ctx.parts.imps.waitForLifecycle).toHaveBeenCalledBefore(ctx.parts.imps.sleepAllImps);
  expect(ctx.parts.imps.memoryWarm.stopAll).toHaveBeenCalledOnce();
  expect(ctx.parts.stopSessionLogs).toHaveBeenCalledOnce();
  expect(ctx.parts.operations.stop).toHaveBeenCalledOnce();
  expect(ctx.parts.storage.stop).toHaveBeenCalledOnce();
  expect(ctx.parts.stopTelemetry).toHaveBeenCalledOnce();
  expect(ctx.parts.db.destroy).toHaveBeenCalledOnce();
  expect(ctx.parts.dbWrites.stop).toHaveBeenCalledBefore(ctx.parts.diskUsage.stop);
  expect(ctx.parts.diskUsage.stop).toHaveBeenCalledBefore(ctx.firstTicker.stop);
  expect(ctx.secondTicker.stop).toHaveBeenCalledBefore(ctx.stopSsh);
  expect(ctx.stopSsh).toHaveBeenCalledBefore(ctx.parts.broker.stop);
  expect(ctx.parts.broker.stop).toHaveBeenCalledBefore(ctx.parts.https.stop);
  expect(ctx.parts.https.stop).toHaveBeenCalledBefore(ctx.parts.tailnetNames.stop);
  expect(ctx.parts.tailnetNames.stop).toHaveBeenCalledBefore(ctx.parts.publicMcp.stop);
  expect(ctx.parts.publicMcp.stop).toHaveBeenCalledBefore(ctx.parts.api.stop);
  expect(ctx.parts.api.stop).toHaveBeenCalledBefore(ctx.parts.closeExecSessions);
  expect(ctx.parts.closeExecSessions).toHaveBeenCalledBefore(ctx.parts.egress.stop);
  expect(ctx.parts.egress.stop).toHaveBeenCalledBefore(ctx.parts.imps.sleepAllImps);
  expect(ctx.parts.imps.sleepAllImps).toHaveBeenCalledBefore(ctx.parts.imps.memoryWarm.stopAll);
  expect(ctx.parts.imps.memoryWarm.stopAll).toHaveBeenCalledBefore(ctx.parts.stopSessionLogs);
  expect(ctx.parts.stopSessionLogs).toHaveBeenCalledBefore(ctx.parts.operations.stop);
  expect(ctx.parts.operations.stop).toHaveBeenCalledBefore(ctx.parts.storage.stop);
  expect(ctx.parts.storage.stop).toHaveBeenCalledBefore(ctx.parts.db.destroy);
  expect(ctx.parts.db.destroy).toHaveBeenCalledBefore(ctx.parts.stopTelemetry);
});

test('it closes the library after the public listener and before the database', async () => {
  const ctx = setupTest();
  const oauth = { close: mock(() => Promise.resolve()) };

  await stopImpd({ ...ctx.parts, oauth }, { sleepImps: true });

  expect(ctx.parts.publicMcp.stop).toHaveBeenCalledBefore(oauth.close);
  expect(oauth.close).toHaveBeenCalledBefore(ctx.parts.db.destroy);
});

test('it waits for a stop under way before it stops the next part', async () => {
  const ctx = setupTest();
  const held = Promise.withResolvers<void>();
  const tailnetNames = { stop: mock(() => held.promise) };
  const stopping = stopImpd({ ...ctx.parts, tailnetNames }, { sleepImps: true });

  await waitFor(() => {
    expect(tailnetNames.stop).toHaveBeenCalledOnce();
  });

  const apiStopsWhileHeld = ctx.parts.api.stop.mock.calls.length;

  held.resolve();

  await stopping;

  expect(apiStopsWhileHeld).toBe(0);
  expect(ctx.parts.api.stop).toHaveBeenCalledOnce();
});

test("it closes the broker and the egress only once a removed imp's slot is free", async () => {
  const ctx = setupTest();
  const freed = Promise.withResolvers<void>();
  const guestNetwork = { waitForReleases: mock(() => freed.promise) };

  const stopping = stopImpd(
    { ...ctx.parts, imps: { ...ctx.parts.imps, guestNetwork } },
    { sleepImps: true },
  );

  await waitFor(() => {
    expect(guestNetwork.waitForReleases).toHaveBeenCalledOnce();
  });

  const closesWhileHeld = [
    ctx.parts.broker.stop.mock.calls.length,
    ctx.parts.egress.stop.mock.calls.length,
  ];

  freed.resolve();

  await stopping;

  expect(closesWhileHeld).toStrictEqual([0, 0]);
  expect(ctx.parts.broker.stop).toHaveBeenCalledOnce();
  expect(ctx.parts.egress.stop).toHaveBeenCalledOnce();
});

test('it ends every open connection when it stops the api', async () => {
  const ctx = setupTest();

  await stopImpd(ctx.parts, { sleepImps: true });

  expect(ctx.parts.api.stop).toHaveBeenCalledExactlyOnceWith(true);
});

test('it sleeps every imp before it stops storage', async () => {
  const ctx = setupTest();

  await stopImpd(ctx.parts, { sleepImps: true });

  expect(ctx.parts.imps.sleepAllImps).toHaveBeenCalledBefore(ctx.parts.storage.stop);

  expect(ctx.logs).toContainEqual(
    expect.stringMatching(/^INFO impd\.stop every imp asleep in \d+ms$/v),
  );
});

test('it waits for the lifecycle and sleeps no imp when it stops for a restart in place', async () => {
  const ctx = setupTest();

  const result = await stopImpd(ctx.parts, { sleepImps: false });

  expect(result.steps).toPartiallyContain({ step: 'lifecycle', outcome: 'stopped' });
  expect(ctx.parts.imps.sleepAllImps).not.toHaveBeenCalled();
});

test('it skips the parts the config leaves off, and leaves a caller database open', async () => {
  const ctx = setupTest();

  const result = await stopImpd(
    { ...ctx.parts, https: null, closers: [], publicMcp: null, stopTelemetry: null, db: null },
    { sleepImps: true },
  );

  expect(result.steps.map((entry) => entry.step)).toStrictEqual([
    'db-writes',
    'disk-usage',
    'tickers',
    'slots',
    'broker',
    'tailnet-names',
    'api',
    'exec-sessions',
    'egress',
    'sleep',
    'templates',
    'memory-warms',
    'session-logs',
    'operations',
    'background',
    'storage',
  ]);
});

test('it logs a step that fails and goes on to the next', async () => {
  const ctx = setupTest();

  const result = await stopImpd(
    { ...ctx.parts, tailnetNames: { stop: () => Promise.reject(new Error('port gone')) } },
    { sleepImps: true },
  );

  expect(result.steps).toPartiallyContain({ step: 'tailnet-names', outcome: 'failed' });
  expect(ctx.logs).toContain('WARNING impd.stop tailnet-names failed: port gone');
  expect(ctx.parts.api.stop).toHaveBeenCalledOnce();
});

test('it goes on past a step still running at its limit', async () => {
  const ctx = setupTest();

  const result = await stopImpd(
    { ...ctx.parts, tailnetNames: { stop: () => new Promise<void>(() => {}) } },
    { sleepImps: true, stepMaxMs: 5 },
  );

  expect(result.steps).toPartiallyContain({ step: 'tailnet-names', outcome: 'timed-out' });
  expect(ctx.logs).toContain('INFO impd.stop tailnet-names still running after 5ms; going on');
  expect(ctx.parts.db.destroy).toHaveBeenCalledOnce();
});

test('it leaves the database open while a sleep still runs at the deadline', async () => {
  const ctx = setupTest();

  const result = await stopImpd(
    {
      ...ctx.parts,
      imps: { ...ctx.parts.imps, sleepAllImps: () => new Promise<void>(() => {}) },
    },
    { sleepImps: true, deadlineMs: 50 },
  );

  expect(result.steps).toPartiallyContain({ step: 'sleep', outcome: 'timed-out' });
  expect(ctx.parts.db.destroy).not.toHaveBeenCalled();
  expect(ctx.parts.storage.stop).toHaveBeenCalledOnce();
  expect(ctx.parts.stopTelemetry).not.toHaveBeenCalled();
  expect(ctx.logs).not.toContainEqual(expect.stringContaining('every imp asleep'));
});

test('it leaves the operations running while a sleep still runs at the deadline', async () => {
  const ctx = setupTest();

  await stopImpd(
    {
      ...ctx.parts,
      imps: { ...ctx.parts.imps, sleepAllImps: () => new Promise<void>(() => {}) },
    },
    { sleepImps: true, deadlineMs: 50 },
  );

  expect(ctx.parts.operations.stop).not.toHaveBeenCalled();
});

test('it names the work it leaves unfinished before it returns, even with no time left', async () => {
  const ctx = setupTest();
  const background = createImpdBackground();
  const writeWork = createWriteWork();

  background.run('water the seedlings', () => new Promise(() => {}));
  writeWork.run('turn the compost', () => new Promise(() => {}));

  const result = await stopImpd(
    { operations: { stop: () => new Promise<void>(() => {}) }, background, dbWrites: writeWork },
    { sleepImps: false, deadlineMs: 0 },
  );

  expect({ result, logs: ctx.logs }).toStrictEqual({
    result: {
      steps: [
        { step: 'db-writes', outcome: 'timed-out' },
        { step: 'operations', outcome: 'timed-out' },
        { step: 'background', outcome: 'timed-out' },
      ],
      isDone: true,
    },
    logs: [
      'WARNING impd.stop going on with work unfinished: turn the compost',
      'INFO impd.stop operations still running after 0ms; going on',
      'WARNING impd.stop going on with work unfinished: water the seedlings',
    ],
  });
});

test('it closes the database when the work that follows its writes fails to stop', async () => {
  const ctx = setupTest();

  const result = await stopImpd(
    {
      dbWrites: { stop: () => Promise.reject(new Error('the writes went on')) },
      db: ctx.parts.db,
    },
    { sleepImps: false },
  );

  expect({ result, logs: ctx.logs }).toStrictEqual({
    result: {
      steps: [
        { step: 'db-writes', outcome: 'failed' },
        { step: 'database', outcome: 'stopped' },
      ],
      isDone: true,
    },
    logs: ['WARNING impd.stop db-writes failed: the writes went on'],
  });
});

test('it runs the background work that an operation starts while it stops', async () => {
  const ctx = setupTest();
  const background = createImpdBackground();
  const water = mock(() => {});

  const operations = {
    stop: async () => {
      await Promise.resolve();

      background.run('water the seedlings', water);
    },
  };

  await stopImpd({ ...ctx.parts, operations, background }, { sleepImps: true });

  expect(water).toHaveBeenCalledOnce();

  expect(ctx.logs).toStrictEqual([
    expect.stringMatching(/^INFO impd\.stop every imp asleep in \d+ms$/v),
  ]);
});

test('it gives one part 40 seconds and all closes together 50 seconds', async () => {
  const ctx = setupTest();
  const clock = createFakeClock();
  const schedule = mock(clock.schedule);
  const held = Promise.withResolvers<void>();
  const first = mock(() => held.promise);
  const second = mock(() => held.promise);

  const closing = stopImpd(
    {
      closers: [
        { name: 'first', close: first },
        { name: 'second', close: second },
      ],
      imps: ctx.parts.imps,
    },
    { sleepImps: true, timer: { now: clock.now, schedule } },
  );

  await waitFor(() => {
    expect(second).toHaveBeenCalledOnce();
  });

  clock.advance(40_000);

  await waitFor(() => {
    expect(first).toHaveBeenCalledOnce();
  });

  clock.advance(10_000);

  const result = await closing;

  held.resolve();

  const budgets = schedule.mock.calls.map((call) => call[1]);

  expect(budgets.slice(0, 4)).toStrictEqual([2500, 40_000, 10_000, 50_000]);

  expect(result.steps.slice(0, 4)).toStrictEqual([
    { step: 'slots', outcome: 'stopped' },
    { step: 'second', outcome: 'timed-out' },
    { step: 'first', outcome: 'timed-out' },
    { step: 'sleep', outcome: 'stopped' },
  ]);
});

test('it stops scheduling all loops before draining any of them', async () => {
  const ctx = setupTest();
  const held = Promise.withResolvers<{ unfinished: string[] }>();
  const stop = mock(() => held.promise);
  const closing = stopImpd({ ...ctx.parts, dbWrites: { stop } }, { sleepImps: false });
  const cancelled = ctx.secondTicker.stop.mock.calls.length;

  held.resolve({ unfinished: [] });

  await closing;

  expect(cancelled).toBe(1);
});

test('it begins the secret refresh and HTTPS drains alongside a blocked follower', async () => {
  const ctx = setupTest();
  const held = Promise.withResolvers<{ unfinished: string[] }>();
  const secrets = { stopRefreshes: mock(() => Promise.resolve()) };
  const https = { ...ctx.parts.https, stopLoops: mock(() => Promise.resolve()) };

  const closing = stopImpd(
    { ...ctx.parts, secrets, https, dbWrites: { stop: () => held.promise } },
    { sleepImps: false },
  );

  const started = [secrets.stopRefreshes.mock.calls.length, https.stopLoops.mock.calls.length];

  held.resolve({ unfinished: [] });

  await closing;

  expect(started).toStrictEqual([1, 1]);
});

test('it keeps the database open for a refresh that outlives its deadline', async () => {
  const ctx = setupTest();
  const held = Promise.withResolvers<void>();
  const secrets = { stopRefreshes: () => held.promise };

  const result = await stopImpd({ ...ctx.parts, secrets }, { sleepImps: false, deadlineMs: 10 });

  held.resolve();

  expect(result.isDone).toBeFalse();
  expect(ctx.parts.db.destroy).not.toHaveBeenCalled();
});

test('it drains an outstanding refresh while an earlier closer takes its full budget', async () => {
  const ctx = setupTest();
  const timer = createFakeClock();
  const written = mock(() => {});
  const close = mock(() => timer.sleep(40_000));

  const secrets = {
    stopRefreshes: async () => {
      await timer.sleep(20_000);

      written();
    },
  };

  const stopping = stopImpd(
    { ...ctx.parts, secrets, closers: [{ name: 'previous', close }] },
    { sleepImps: false, timer },
  );

  await waitFor(() => {
    expect(close).toHaveBeenCalledOnce();
  });

  timer.advance(20_000);

  await waitFor(() => {
    expect(written).toHaveBeenCalledOnce();
  });

  timer.advance(20_000);

  const result = await stopping;

  expect(result.isDone).toBeTrue();
  expect(written).toHaveBeenCalledBefore(ctx.parts.db.destroy);
});
