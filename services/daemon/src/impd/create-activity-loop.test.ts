import { expect, onTestFinished, test } from 'bun:test';
import type { Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import {
  ActivitySchema,
  FRAME_TYPES,
  PingSchema,
  RequestSchema,
  decodeMessageFrame,
  encodeJsonFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import { openForwardTunnel, openReverseForward } from '@impz/client';
import type { ReverseRelay } from '@impz/client';
import { buildStubAnswerQueue } from '@impz/shared/test-utils/build-stub-answer-queue';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpByName } from '../core/rows/list-imps';
import { readStoredImp } from '../core/write-imp/read-stored-imp';
import { seedLoopbackImp } from '../test-utils/core/seed-loopback-imp';
import { withNamedImp } from '../test-utils/core/with-named-imp';
import { seedAwakeUntil } from '../test-utils/platform/seed-awake-until';
import { startStubHeaderEcho } from '../test-utils/services/start-stub-header-echo';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';

// The agent of each guest answers as an idle one, and each server in an imp sends back what it
// reads. A test that stands in for the agent itself passes no guest.
async function setupTest(
  env: Readonly<Record<string, string>> = {},
  options?: Pick<TestImpdOptions, 'guest'>,
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const cpu: { readTicks: () => number | null } = { readTicks: () => null };

  const harness = await startTestImpd(stack, {
    frozenClockMs: Date.UTC(2026, 0, 1),
    env,
    boundaries: { host: { readCpuTicks: () => Promise.resolve(cpu.readTicks()) } },
    ...(options ?? { guest: { dial: () => new PassThrough() } }),
  });

  await harness.createTestImage('ubuntu');

  const openWebSocket = async (name: string) => {
    const upstream = startStubHeaderEcho(stack);

    const imp = await seedLoopbackImp(
      { db: harness.db, imps: harness.impd.imps },
      { name, httpPort: upstream.port },
    );

    await harness.impd.proxy.syncListeners();

    const port = harness.impd.proxy.readImpPort(imp.id);

    const socket = new WebSocket(`ws://127.0.0.1:${String(port)}/`);

    onTestFinished(() => {
      socket.close();
    });

    await new Promise((resolve) => {
      socket.addEventListener('open', resolve);
    });

    return { imp, socket };
  };

  // assigned, not spread: a spread reads the harness's parts once
  return Object.assign(harness, { stack, cpu, openWebSocket });
}

test('it keeps an idle imp awake before its awake deadline', async () => {
  const ctx = await setupTest({ IMP_IDLE_TIMEOUT_S: '1' });
  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  await seedAwakeUntil(ctx.impd.tableCore, imp.id, ctx.now() + 60_000);

  ctx.advance(30_000);

  await ctx.impd.idle.runCheck();

  const checked = await readImpByName(ctx.db, 'dev');

  expect(checked?.state).toBe('running');
});

test('it sleeps an idle imp after its awake deadline', async () => {
  const ctx = await setupTest({ IMP_IDLE_TIMEOUT_S: '1' });
  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  await seedAwakeUntil(ctx.impd.tableCore, imp.id, ctx.now() + 60_000);

  ctx.advance(60_000 + 1);

  await ctx.impd.idle.runCheck();

  const checked = await readImpByName(ctx.db, 'dev');

  expect(checked?.state).toBe('sleeping');
});

test('it moves the last active time of a busy guest and leaves its last request time unset', async () => {
  const ctx = await setupTest({ IMP_IDLE_TIMEOUT_S: '1' });

  await ctx.impd.imps.createImp({ name: 'dev' });

  const ticks = buildStubAnswerQueue([0, 100]);

  ctx.cpu.readTicks = () => ticks.next();

  await ctx.impd.idle.runCheck();

  ctx.advance(1000);

  await ctx.impd.idle.runCheck();

  const checked = await readImpByName(ctx.db, 'dev');

  expect({
    lastActiveAt: checked?.lastActiveAt,
    lastRequestAt: checked?.lastRequestAt,
  }).toStrictEqual({ lastActiveAt: new Date(ctx.now()), lastRequestAt: null });
});

test('it keeps the activity clock through an impd restart and waits the whole idle time', async () => {
  const ctx = await setupTest();

  await ctx.impd.imps.createImp({ name: 'cedar' });

  ctx.cpu.readTicks = () => 0;

  await ctx.impd.idle.runCheck();

  ctx.advance(20_000);

  const activeAt = new Date(ctx.now());

  ctx.cpu.readTicks = () => 1000;

  await ctx.impd.idle.runCheck();

  // the restart comes later than the use, so a clock that starts again at the restart shows
  ctx.advance(10_000);

  await ctx.restartImpd();

  ctx.advance(49_999);

  await ctx.impd.idle.runCheck();

  const before = await readImpByName(ctx.db, 'cedar');

  // a second restart, so the look that finds the imp idle long enough is the first one too
  await ctx.restartImpd();

  ctx.advance(1);

  await ctx.impd.idle.runCheck();

  const after = await readImpByName(ctx.db, 'cedar');

  expect({
    before: before?.state,
    activeAt: before?.lastActiveAt,
    after: after?.state,
  }).toStrictEqual({ before: 'running', activeAt, after: 'sleeping' });
});

test('it shows a caller the last request as now while a proxied WebSocket stays open', async () => {
  const ctx = await setupTest();

  await ctx.openWebSocket('web');

  ctx.advance(30 * 60_000);

  await ctx.impd.idle.runCheck();

  const shown = await ctx.client.imps.get({ name: 'web' });

  expect({ state: shown.state, lastRequestAt: shown.lastRequestAt }).toStrictEqual({
    state: 'running',
    lastRequestAt: new Date(ctx.now()),
  });
});

test('it leaves the stored last request alone while a proxied WebSocket stays open', async () => {
  const ctx = await setupTest();

  await ctx.openWebSocket('web');

  const opened = await readImpByName(ctx.db, 'web');

  ctx.advance(30 * 60_000);

  await ctx.impd.idle.runCheck();

  const checked = await readImpByName(ctx.db, 'web');

  expect({ at: checked?.lastRequestAt, active: checked?.lastActiveAt }).toStrictEqual({
    at: opened?.lastRequestAt,
    active: new Date(ctx.now()),
  });
});

test('it keeps an imp awake while a tunnel to it is open, and sleeps it after', async () => {
  const ctx = await setupTest();

  await ctx.impd.imps.createImp({ name: 'dev' });

  const opened = Promise.withResolvers<void>();

  const tunnel = openForwardTunnel({
    baseUrl: ctx.url,
    token: TEST_TOKEN,
    name: 'dev',
    port: 8080,
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onOpened: opened.resolve,
    onData: () => {},
    onEof: () => {},
    onEnd: () => {},
  });

  await opened.promise;

  ctx.advance(30 * 60_000);

  await ctx.impd.idle.runCheck();

  const held = await readImpByName(ctx.db, 'dev');

  tunnel.close();

  const left = await waitFor(async () => {
    ctx.advance(30 * 60_000);

    await ctx.impd.idle.runCheck();

    const imp = await readImpByName(ctx.db, 'dev');

    invariant(imp?.state === 'sleeping');

    return imp;
  });

  expect(held?.state).toBe('running');
  expect(left.state).toBe('sleeping');
});

test('it keeps an imp awake while a relay of a reverse forward is open, and not for its listener', async () => {
  const ctx = await setupTest();

  await ctx.impd.imps.createImp({ name: 'dev' });

  const guest = await ctx.startGuest('dev');

  const relays: ReverseRelay[] = [];

  const forward = openReverseForward({
    baseUrl: ctx.url,
    token: TEST_TOKEN,
    name: 'dev',
    guest: { network: 'tcp', port: 4000 },
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onConnection: (accept) => {
      relays.push(accept({ onData: () => {}, onEof: () => {}, onClose: () => {} }));
    },
  });

  onTestFinished(forward.stop);

  await forward.listening;

  const stream = await guest.connect(4000);

  ctx.advance(30 * 60_000);

  await ctx.impd.idle.runCheck();

  const held = await readImpByName(ctx.db, 'dev');

  stream.destroy();

  const left = await waitFor(async () => {
    ctx.advance(30 * 60_000);

    await ctx.impd.idle.runCheck();

    const imp = await readImpByName(ctx.db, 'dev');

    invariant(imp?.state === 'sleeping');

    return imp;
  });

  expect(relays).toHaveLength(1);
  expect(held?.state).toBe('running');
  expect(left.state).toBe('sleeping');
});

test('it still relays a proxied WebSocket that was open and quiet past the idle time', async () => {
  const ctx = await setupTest();
  const web = await ctx.openWebSocket('web');

  ctx.advance(30 * 60_000);

  await ctx.impd.idle.runCheck();

  const reply = new Promise<string>((resolve) => {
    web.socket.addEventListener('message', (event) => {
      resolve(String(event.data));
    });
  });

  web.socket.send('still here');

  await expect(reply).resolves.toBe('still here');
});

test('it sleeps an idle imp once its proxied WebSocket has closed', async () => {
  const ctx = await setupTest();
  const web = await ctx.openWebSocket('web');

  web.socket.close();

  await waitFor(() => {
    expect(ctx.impd.imps.tracker.count(web.imp.id, 'proxy')).toBe(0);
  });

  ctx.advance(30 * 60_000);

  await ctx.impd.idle.runCheck();

  const checked = await readImpByName(ctx.db, 'web');

  expect(checked?.state).toBe('sleeping');
});

test('it shows the inner container of an awake imp as its agent last reported it', async () => {
  const ctx = await setupTest({}, {});
  const imp = await ctx.imps.createImp({ name: 'dev' });

  await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    inner: { up: false, restarts: 3, lastError: 'start inner init: exit status 1' },
    stack: ctx.stack,
  });

  const record = await readStoredImp(ctx.db, imp.id);

  invariant(record);

  await ctx.impd.idle.runCheck();

  const shown = await ctx.imps.toApi(record);

  expect(shown.inner).toStrictEqual({
    up: false,
    restarts: 3,
    lastError: 'start inner init: exit status 1',
  });
});

test('it shows no inner container once the agent stops answering', async () => {
  const ctx = await setupTest({}, {});
  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    inner: { up: false, restarts: 3 },
    stack: ctx.stack,
  });

  const record = await readStoredImp(ctx.db, imp.id);

  invariant(record);

  await ctx.impd.idle.runCheck();

  agent.close();

  await ctx.impd.idle.runCheck();

  const shown = await ctx.imps.toApi(record);

  expect(shown).not.toContainKey('inner');
});

test('it shows no inner container from before a sleep once the imp wakes', async () => {
  const ctx = await setupTest({}, {});
  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    inner: { up: false, restarts: 3 },
    stack: ctx.stack,
  });

  const record = await readStoredImp(ctx.db, imp.id);

  invariant(record);

  await ctx.impd.idle.runCheck();

  const before = await ctx.imps.toApi(record);

  agent.close();

  await withNamedImp(ctx.db, 'dev', ctx.imps.sleepImp);

  const awake = await withNamedImp(ctx.db, 'dev', ctx.imps.wakeImp);
  const shown = await ctx.imps.toApi(awake);

  expect(before.inner).toStrictEqual({ up: false, restarts: 3 });
  expect(shown.state).toBe('running');
  expect(shown).not.toContainKey('inner');
});

test('it shows no inner container for an agent from before 0.14.0', async () => {
  const ctx = await setupTest({}, {});
  const imp = await ctx.imps.createImp({ name: 'dev' });

  await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket, request) => {
      const isPing = decodeMessageFrame(RequestSchema, request).op === 'ping';

      // plain JSON: the schema's encoder writes boot_steps and sessions, which 0.13.0 never sent
      const answer = isPing
        ? { ok: true, version: '0.13.0' }
        : { tcp_established: 0, exec_sessions: 0, load1: 0 };

      socket.end(encodeJsonFrame(FRAME_TYPES.response, answer));
    },
    { stack: ctx.stack },
  );

  const record = await readStoredImp(ctx.db, imp.id);

  invariant(record);

  await ctx.impd.idle.runCheck();

  const shown = await ctx.imps.toApi(record);

  expect(shown).not.toContainKey('inner');
});

test('it asks for activity and inner status together without opening a use or changing timestamps', async () => {
  const ctx = await setupTest({}, {});
  const imp = await ctx.imps.createImp({ name: 'linden' });
  const before = await readImpByName(ctx.db, imp.name);

  invariant(before);

  const sockets = new Map<string, Socket>();

  const uses: number[] = [];

  const agent = await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket, request) => {
      const operation = decodeMessageFrame(RequestSchema, request).op;

      uses.push(ctx.imps.tracker.count(imp.id));
      sockets.set(operation, socket);

      if (sockets.size === 2) {
        sockets.get('ping')?.end();
        sockets.get('activity')?.end(encodeMessageFrame(FRAME_TYPES.response, ActivitySchema, {}));
      }
    },
    { stack: ctx.stack },
  );

  ctx.advance(2000);

  await ctx.impd.idle.runCheck();

  const after = await readImpByName(ctx.db, imp.name);

  expect(agent.received).toHaveLength(2);
  expect(uses).toStrictEqual([0, 0]);

  expect(ctx.impd.activity?.readLast(imp.id, before.vmId)).toStrictEqual({
    tcpConnections: 0,
    sessions: [],
    inner: null,
  });

  expect(after?.lastActiveAt).toStrictEqual(before.lastActiveAt);
  expect(after?.lastRequestAt).toStrictEqual(before.lastRequestAt);
});

test('it waits the full idle interval after TCP activity even when only the ping still answers', async () => {
  const ctx = await setupTest({}, {});
  const imp = await ctx.imps.createImp({ name: 'linden' });

  const state = { answering: true };

  await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket, request) => {
      const operation = decodeMessageFrame(RequestSchema, request).op;

      if (operation === 'ping') {
        socket.end(
          encodeMessageFrame(FRAME_TYPES.response, PingSchema, { ok: true, inner: { up: true } }),
        );
      } else if (state.answering) {
        socket.end(encodeMessageFrame(FRAME_TYPES.response, ActivitySchema, { tcpEstablished: 1 }));
      } else {
        socket.end();
      }
    },
    { stack: ctx.stack },
  );

  const timeoutMs = ctx.config.idleTimeoutS * 1000;

  ctx.advance(timeoutMs);

  await ctx.impd.idle.runCheck();

  state.answering = false;

  ctx.advance(timeoutMs - 1);

  await ctx.impd.idle.runCheck();

  const awake = await readImpByName(ctx.db, imp.name);

  invariant(awake);

  const last = ctx.impd.activity?.readLast(imp.id, awake.vmId);

  ctx.advance(1);

  await ctx.impd.idle.runCheck();

  const asleep = await readImpByName(ctx.db, imp.name);

  expect(awake.state).toBe('running');
  expect(last).toBeNull();
  expect(asleep?.state).toBe('sleeping');
});

test('it keeps a guest answer across a healthy status read without losing a lifecycle interruption', async () => {
  const ctx = await setupTest({}, {});
  const imp = await ctx.imps.createImp({ name: 'cedar' });

  const pending = Promise.withResolvers<Socket>();

  await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket, request) => {
      if (decodeMessageFrame(RequestSchema, request).op === 'ping') {
        socket.end(
          encodeMessageFrame(FRAME_TYPES.response, PingSchema, {
            ok: true,
            inner: { up: true, restarts: 2 },
          }),
        );
      } else {
        pending.resolve(socket);
      }
    },
    { stack: ctx.stack },
  );

  const pass = ctx.impd.idle.runCheck();

  const socket = await pending.promise;

  await ctx.client.imps.get({ name: imp.name });

  socket.end(encodeMessageFrame(FRAME_TYPES.response, ActivitySchema, {}));

  await pass;

  const shown = await ctx.client.imps.get({ name: imp.name });

  expect(shown.inner).toStrictEqual({ up: true, restarts: 2 });
});

test('it measures CPU from the sample time even when the second reading arrives late', async () => {
  const ctx = await setupTest({ IMP_IDLE_TIMEOUT_S: '2' });

  await ctx.impd.imps.createImp({ name: 'cedar' });

  const samples = buildStubAnswerQueue([0, 24]);
  const delays = buildStubAnswerQueue([0, 900]);

  ctx.cpu.readTicks = () => {
    const ticks = samples.next();

    ctx.advance(delays.next());

    return ticks;
  };

  await ctx.impd.idle.runCheck();

  ctx.advance(2000);

  const sampledAt = new Date(ctx.now());

  await ctx.impd.idle.runCheck();

  const record = await readImpByName(ctx.db, 'cedar');

  expect(record?.state).toBe('running');
  expect(record?.lastActiveAt).toStrictEqual(sampledAt);
});
