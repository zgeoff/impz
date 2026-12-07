import { expect, onTestFinished, test } from 'bun:test';
import { startStubSilentOrigin } from '@impz/daemon/test-utils';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { readNextDelayMs } from '@impz/shared/test-utils/read-next-delay-ms';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { createImpClient } from '../create-imp-client';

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

  expect(call).rejects.toMatchObject({
    name: 'TimeoutError',
    message: 'impd sent no answer to backups.run in 24 hours',
  });

  const gone = await ctx.origin.longGone;

  expect(gone).toBeUndefined();
});

test('#backups.restore ends at its 24 hour deadline when impd sends no answer', async () => {
  const ctx = setupTest();
  const call = ctx.client.backups.restore({ name: 'dev' });

  await ctx.origin.longHeld;

  expect(ctx.clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(ctx.clock);

  fireNextTimer(ctx.clock);

  expect(pendingMs).toBe(86_400_000);

  expect(call).rejects.toMatchObject({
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

  expect(call).rejects.toMatchObject({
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

  expect(call).rejects.toMatchObject({
    name: 'TimeoutError',
    message: 'impd sent no answer to images.add in 6 hours',
  });
});

test('#images.build ends at its 6 hour deadline when impd sends no answer', async () => {
  const ctx = setupTest();
  const call = ctx.client.images.build({ contextDir: '/srv/app', name: 'app' });

  await ctx.origin.longHeld;

  expect(ctx.clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(ctx.clock);

  fireNextTimer(ctx.clock);

  expect(pendingMs).toBe(21_600_000);

  expect(call).rejects.toMatchObject({
    name: 'TimeoutError',
    message: 'impd sent no answer to images.build in 6 hours',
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

  expect(call).rejects.toMatchObject({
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

  expect(call).rejects.toMatchObject({
    name: 'TimeoutError',
    message: 'impd sent no answer to moves.abort in an hour',
  });
});

test('#moves.resume ends at its one hour deadline when impd sends no answer', async () => {
  const ctx = setupTest();
  const call = ctx.client.moves.resume({ name: 'dev' });

  await ctx.origin.longHeld;

  expect(ctx.clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(ctx.clock);

  fireNextTimer(ctx.clock);

  expect(pendingMs).toBe(3_600_000);

  expect(call).rejects.toMatchObject({
    name: 'TimeoutError',
    message: 'impd sent no answer to moves.resume in an hour',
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

  expect(call).rejects.toMatchObject({
    name: 'TimeoutError',
    message: 'impd sent no answer to backups.run in 24 hours',
  });

  const gone = await ctx.origin.longGone;

  expect(gone).toBeUndefined();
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

  expect(call).rejects.toMatchObject({ name: 'AbortError' });

  const gone = await ctx.origin.longGone;

  expect(gone).toBeUndefined();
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
  expect(call).rejects.toThrow();
});
