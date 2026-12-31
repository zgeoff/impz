import { expect, onTestFinished, test } from 'bun:test';
import { startStubSilentOrigin } from '@impz/daemon/test-utils';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { readNextDelayMs } from '@impz/shared/test-utils/read-next-delay-ms';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { createImpClient } from '../create-imp-client';
import { createRpcClient } from './create-rpc-client';
import { sendLongCall } from './send-long-call';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const origin = startStubSilentOrigin(stack, { controlPath: '/rpc/imps/list' });
  const clock = createFakeClock();

  const client = createImpClient({
    url: origin.origin,
    token: 'root-token',
    startTimer: clock.schedule,
  });

  return { stack, origin, clock, client };
}

test('#backups.run ends at its 24 hour deadline when impd sends no answer', async () => {
  const ctx = setupTest();
  const call = ctx.client.backups.run();

  await ctx.origin.longHeld;

  expect(ctx.clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(ctx.clock);

  fireNextTimer(ctx.clock);

  expect(pendingMs).toBe(86_400_000);

  await expect(call).rejects.toMatchObject({
    name: 'TimeoutError',
    message: 'impd sent no answer to backups.run in 24 hours',
  });

  await ctx.origin.longGone;
});

test('#backups.restore ends at its 24 hour deadline when impd sends no answer', async () => {
  const ctx = setupTest();
  const call = ctx.client.backups.restore({ name: 'dev' });

  await ctx.origin.longHeld;

  expect(ctx.clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(ctx.clock);

  fireNextTimer(ctx.clock);

  expect(pendingMs).toBe(86_400_000);

  await expect(call).rejects.toMatchObject({
    name: 'TimeoutError',
    message: 'impd sent no answer to backups.restore in 24 hours',
  });
});

test('#backups.check ends at its 24 hour deadline when impd sends no answer', async () => {
  const ctx = setupTest();
  const call = ctx.client.backups.check({});

  await ctx.origin.longHeld;

  expect(ctx.clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(ctx.clock);

  fireNextTimer(ctx.clock);

  expect(pendingMs).toBe(86_400_000);

  await expect(call).rejects.toMatchObject({
    name: 'TimeoutError',
    message: 'impd sent no answer to backups.check in 24 hours',
  });
});

test('#images.add ends at its 6 hour deadline when impd sends no answer', async () => {
  const ctx = setupTest();
  const call = ctx.client.images.add({ ref: 'busybox:1.37' });

  await ctx.origin.longHeld;

  expect(ctx.clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(ctx.clock);

  fireNextTimer(ctx.clock);

  expect(pendingMs).toBe(21_600_000);

  await expect(call).rejects.toMatchObject({
    name: 'TimeoutError',
    message: 'impd sent no answer to images.add in 6 hours',
  });
});

test('#images.build ends at its 24 hour deadline when impd sends no answer', async () => {
  const ctx = setupTest();
  const call = ctx.client.images.build({ contextDir: '/srv/app', name: 'app' });

  await ctx.origin.longHeld;

  expect(ctx.clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(ctx.clock);

  fireNextTimer(ctx.clock);

  expect(pendingMs).toBe(86_400_000);

  await expect(call).rejects.toMatchObject({
    name: 'TimeoutError',
    message: 'impd sent no answer to images.build in 24 hours',
  });
});

test('#system.gc ends at its one hour deadline when impd sends no answer', async () => {
  const ctx = setupTest();
  const call = ctx.client.system.gc({});

  await ctx.origin.longHeld;

  expect(ctx.clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(ctx.clock);

  fireNextTimer(ctx.clock);

  expect(pendingMs).toBe(3_600_000);

  await expect(call).rejects.toMatchObject({
    name: 'TimeoutError',
    message: 'impd sent no answer to system.gc in an hour',
  });
});

test('#moves.abort ends at its one hour deadline when impd sends no answer', async () => {
  const ctx = setupTest();
  const call = ctx.client.moves.abort({ name: 'dev' });

  await ctx.origin.longHeld;

  expect(ctx.clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(ctx.clock);

  fireNextTimer(ctx.clock);

  expect(pendingMs).toBe(3_600_000);

  await expect(call).rejects.toMatchObject({
    name: 'TimeoutError',
    message: 'impd sent no answer to moves.abort in an hour',
  });
});

test('#moves.send ends at its 6 hour deadline when impd sends no answer', async () => {
  const ctx = setupTest();
  const call = ctx.client.moves.send({ name: 'dev', to: 'cobalt' });

  await ctx.origin.longHeld;

  expect(ctx.clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(ctx.clock);

  fireNextTimer(ctx.clock);

  expect(pendingMs).toBe(21_600_000);

  await expect(call).rejects.toMatchObject({
    name: 'TimeoutError',
    message: 'impd sent no answer to moves.send in 6 hours',
  });
});

test('#backups.run hands on the answer that comes before its deadline, and stops the deadline', async () => {
  const ctx = setupTest();

  const origin = startStubSilentOrigin(ctx.stack, {
    controlPath: '/rpc/imps/list',
    answer: () => Response.json({ json: { ok: true } }),
  });

  const client = createImpClient({
    url: origin.origin,
    token: 'root-token',
    startTimer: ctx.clock.schedule,
  });

  const control = new AbortController();

  const controlCall = fetch(`${origin.origin}/rpc/imps/list`, {
    method: 'POST',
    body: '{}',
    signal: control.signal,
  });

  const call = client.backups.run();

  await Promise.all([origin.controlHeld, origin.longHeld]);

  control.abort();

  await Promise.allSettled([controlCall]);

  const answer: unknown = await call;

  expect(answer).toStrictEqual({ ok: true });
  expect(ctx.clock.countPending()).toBe(0);
});

// a browser the SDK serves (Firefox 121–123) has no AbortSignal.any
test('#backups.run ends at its deadline in a runtime without AbortSignal.any', async () => {
  const ctx = setupTest();
  const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any');

  invariant(any);

  Reflect.deleteProperty(AbortSignal, 'any');

  onTestFinished(() => {
    Object.defineProperty(AbortSignal, 'any', any);
  });

  const call = ctx.client.backups.run();

  await ctx.origin.longHeld;

  fireNextTimer(ctx.clock);

  expect('any' in AbortSignal).toBe(false);

  await expect(call).rejects.toMatchObject({
    name: 'TimeoutError',
    message: 'impd sent no answer to backups.run in 24 hours',
  });

  await ctx.origin.longGone;
});

test('#backups.run ends when its caller aborts in a runtime without AbortSignal.any', async () => {
  const ctx = setupTest();
  const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any');

  invariant(any);

  Reflect.deleteProperty(AbortSignal, 'any');

  onTestFinished(() => {
    Object.defineProperty(AbortSignal, 'any', any);
  });

  const caller = new AbortController();

  const call = ctx.client.backups.run(undefined, { signal: caller.signal });

  await ctx.origin.longHeld;

  caller.abort();

  await expect(call).rejects.toMatchObject({ name: 'AbortError' });

  await ctx.origin.longGone;
});

test('#backups.run throws the error of a transport that throws at once, and stops its deadline', async () => {
  const clock = createFakeClock();

  const transportError = new Error('no transport');

  const sendClientRequest = () => {
    throw transportError;
  };

  const client = createImpClient({
    url: 'http://impd.test',
    token: 'root-token',
    startTimer: clock.schedule,
    fetch: sendClientRequest,
  });

  const [settled] = await Promise.allSettled([client.backups.run()]);

  if (settled?.status !== 'rejected') {
    throw new Error('the call did not reject');
  }

  const reason: unknown = settled.reason;

  expect(reason).toBe(transportError);
  expect(clock.delays).toStrictEqual([86_400_000]);
  expect(clock.countPending()).toBe(0);
});

test('#imps.list starts no deadline of its own', async () => {
  const ctx = setupTest();

  const caller = new AbortController();

  const call = ctx.client.imps.list(undefined, { signal: caller.signal });

  await ctx.origin.controlHeld;

  const pending = ctx.clock.countPending();

  caller.abort();

  expect(pending).toBe(0);

  await expect(call).rejects.toThrow();
});

test('#sendLongCall times out a silent unary body after the headers arrived', async () => {
  const clock = createFakeClock();
  const reached = Promise.withResolvers<void>();

  const body = new ReadableStream<Uint8Array>(
    {
      pull: () => {
        reached.resolve();

        return new Promise<void>(() => {});
      },
    },
    { highWaterMark: 0 },
  );

  const send = () =>
    Promise.resolve(new Response(body, { headers: { 'content-type': 'application/json' } }));

  const call = sendLongCall(new Request('http://catalog.test'), {
    send,
    deadlineMs: 3000,
    procedure: 'plan.run',
    startTimer: clock.schedule,
  });

  await reached.promise;

  fireNextTimer(clock);

  await expect(call).rejects.toMatchObject({
    name: 'TimeoutError',
    message: 'impd sent no answer to plan.run in 3 seconds',
  });

  expect(clock.countPending()).toBe(0);
});

test('#sendLongCall ends a stream on caller cancellation after its opening limit was cleared', async () => {
  const clock = createFakeClock();

  const control = new AbortController();

  const cancelled = Promise.withResolvers<void>();

  const body = new ReadableStream<Uint8Array>({
    cancel: () => {
      cancelled.resolve();
    },
  });

  const send = () =>
    Promise.resolve(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));

  const request = new Request('http://catalog.test', { signal: control.signal });

  const response = await sendLongCall(request, {
    send,
    deadlineMs: 1000,
    procedure: 'plan.events',
    startTimer: clock.schedule,
  });

  const reader = response.body?.getReader();

  invariant(reader);

  const pending = reader.read();

  control.abort();

  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

  await cancelled.promise;

  expect(clock.countPending()).toBe(0);
});

test('#createRpcClient applies the same limit to its custom transport under a path prefix', async () => {
  const clock = createFakeClock();
  const received = Promise.withResolvers<string>();

  const rpc = createRpcClient({
    url: 'http://catalog.test/branch/leaf',
    token: null,
    startTimer: clock.schedule,
    fetch: (request) => {
      received.resolve(new URL(request.url).pathname);

      return new Promise<Response>(() => {});
    },
  });

  const pending = rpc.backups.run();

  const path = await received.promise;

  fireNextTimer(clock);

  await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' });

  expect(path).toBe('/branch/leaf/rpc/backups/run');
  expect(clock.delays).toStrictEqual([86_400_000]);
});

test('#sendLongCall cancels a late custom response when the caller has left', async () => {
  const control = new AbortController();

  const late = Promise.withResolvers<Response>();

  const request = new Request('http://catalog.test', { signal: control.signal });

  const cancellation = Promise.withResolvers<void>();

  const body = new ReadableStream<Uint8Array>({
    cancel: () => {
      cancellation.resolve();
    },
  });

  const call = sendLongCall(request, {
    send: () => late.promise,
    deadlineMs: 10_000,
    procedure: 'plan.events',
  });

  control.abort();

  await expect(call).rejects.toMatchObject({ name: 'AbortError' });

  late.resolve(new Response(body));

  await late.promise;

  expect(body.locked).toBe(false);

  await expect(
    Promise.race([cancellation.promise, Promise.resolve('retained')]),
  ).resolves.toBeUndefined();
});
