import { expect, onTestFinished, test } from 'bun:test';
import { readNextDelayMs } from '@impz/shared/test-utils/read-next-delay-ms';
import { createFakeClock } from '@zgeoff/testing/clock';
import { startStubSilentOrigin } from '../../../test-utils/features/start-stub-silent-origin';
import { sendLongRequest } from './send-long-request';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const origin = startStubSilentOrigin(stack);

  return { stack, origin };
}

test('it ends a call with no answer at its deadline, and aborts the request', async () => {
  const ctx = setupTest();
  const clock = createFakeClock();

  const call = sendLongRequest(
    `${ctx.origin.origin}/long`,
    { method: 'POST', body: 'the long call' },
    {
      deadline: { delayMs: 3_600_000, buildError: () => new Error('no answer in 60 minutes') },
      startTimer: clock.schedule,
    },
  );

  await ctx.origin.longHeld;

  expect(clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(clock);

  clock.advance(3_600_000);

  expect(pendingMs).toBe(3_600_000);

  await expect(call).rejects.toThrowWithMessage(Error, 'no answer in 60 minutes');
  await expect(ctx.origin.longGone).toResolve();
});

test('it stops the deadline once the answer comes', async () => {
  const ctx = setupTest();
  const clock = createFakeClock();

  const control = new AbortController();

  const controlCall = fetch(`${ctx.origin.origin}/control`, {
    method: 'POST',
    body: 'the control call',
    signal: control.signal,
  });

  const call = sendLongRequest(
    `${ctx.origin.origin}/long`,
    { method: 'POST', body: 'the long call' },
    {
      deadline: { delayMs: 3_600_000, buildError: () => new Error('no answer in 60 minutes') },
      startTimer: clock.schedule,
    },
  );

  await Promise.all([ctx.origin.controlHeld, ctx.origin.longHeld]);

  control.abort();

  await Promise.allSettled([controlCall]);

  const response = await call;
  const text = await response.text();

  expect(text).toBe('the long answer');
  expect(clock.countPending()).toBe(0);
});

test('it ends a call when its caller’s signal aborts before the deadline', async () => {
  const ctx = setupTest();
  const clock = createFakeClock();

  const caller = new AbortController();

  const call = sendLongRequest(
    `${ctx.origin.origin}/long`,
    { method: 'POST', body: 'the long call', signal: caller.signal },
    {
      deadline: { delayMs: 3_600_000, buildError: () => new Error('no answer in 60 minutes') },
      startTimer: clock.schedule,
    },
  );

  await ctx.origin.longHeld;

  caller.abort();

  await expect(call).rejects.toMatchObject({ name: 'AbortError' });
  await expect(ctx.origin.longGone).toResolve();
});
