import { expect, onTestFinished, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { createStubStartTimer } from '../../test-utils/imp-ops/create-stub-start-timer';
import { startStubStalledSocketApp } from '../../test-utils/network/start-stub-stalled-socket-app';
import { startRealTimer } from '../process/start-real-timer';
import { closeUpstream } from './close-upstream';
import { openUpstreamSocket } from './open-upstream-socket';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return { stack, timers: createStubStartTimer() };
}

test('it closes an upstream that answers with the client’s code, and cancels the timer', async () => {
  const ctx = setupTest();
  const closes: { code: number; reason: string }[] = [];

  const app = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request, server) =>
      server.upgrade(request) ? undefined : new Response('no upgrade', { status: 400 }),
    websocket: {
      message: () => {},
      close: (_ws, code, reason) => {
        closes.push({ code, reason });
      },
    },
  });

  ctx.stack.defer(() => app.stop(true));

  const upstream = await openUpstreamSocket(
    `ws://127.0.0.1:${String(app.port)}/`,
    [],
    new Headers(),
    { timeoutMs: 5000, startTimer: startRealTimer },
  );

  closeUpstream(upstream, 4000, 'done', ctx.timers.startTimer);

  await waitFor(() => {
    expect(upstream.readyState).toBe(WebSocket.CLOSED);
  });

  expect(closes).toStrictEqual([{ code: 4000, reason: 'done' }]);
  expect(ctx.timers.started).toHaveLength(1);
  expect(ctx.timers.readWaiting()).toBeEmpty();
});

test('it terminates an upstream that reads nothing once a minute has passed', async () => {
  const ctx = setupTest();

  const app = await startStubStalledSocketApp(ctx.stack);

  const upstream = await openUpstreamSocket(
    `ws://127.0.0.1:${String(app.port)}/`,
    [],
    new Headers(),
    { timeoutMs: 5000, startTimer: startRealTimer },
  );

  closeUpstream(upstream, 1000, '', ctx.timers.startTimer);

  const [timer] = ctx.timers.started;
  const stateBefore = upstream.readyState;

  timer?.fire();

  await waitFor(() => {
    expect(upstream.readyState).toBe(WebSocket.CLOSED);
  });

  expect(stateBefore).toBe(WebSocket.CLOSING);
  expect(timer?.durationMs).toBe(60_000);
});

test('it leaves alone an upstream that is already closing', async () => {
  const ctx = setupTest();

  const app = await startStubStalledSocketApp(ctx.stack);

  const upstream = await openUpstreamSocket(
    `ws://127.0.0.1:${String(app.port)}/`,
    [],
    new Headers(),
    { timeoutMs: 5000, startTimer: startRealTimer },
  );

  ctx.stack.defer(() => {
    upstream.terminate();
  });

  upstream.close();

  closeUpstream(upstream, 1000, '', ctx.timers.startTimer);

  expect(ctx.timers.started).toBeEmpty();
});
