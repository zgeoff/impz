import { expect, mock, test } from 'bun:test';
import { askHook } from './ask-hook';

function setupTest() {
  const timers: { fire: () => void; delayMs: number }[] = [];
  const stopTimer = mock(() => {});

  return {
    timers,
    stopTimer,
    startTimer: (fire: () => void, delayMs: number) => {
      timers.push({ fire, delayMs });

      return stopTimer;
    },
  };
}

test('it returns the answer of the hook and stops its timer', async () => {
  const ctx = setupTest();

  const reply = await askHook(() => Promise.resolve('ready'), { startTimer: ctx.startTimer });

  expect(reply).toStrictEqual({ kind: 'answer', value: 'ready' });
  expect(ctx.stopTimer).toHaveBeenCalledTimes(1);
});

test('it returns no answer for a hook that rejects', async () => {
  const ctx = setupTest();

  const reply = await askHook(() => Promise.reject(new Error('down')), {
    startTimer: ctx.startTimer,
  });

  expect(reply).toStrictEqual({ kind: 'no answer', error: new Error('down') });
});

test('it returns no answer for a hook that throws before it returns a promise', async () => {
  const ctx = setupTest();

  const reply = await askHook(
    () => {
      throw new Error('broken');
    },
    { startTimer: ctx.startTimer },
  );

  expect(reply).toStrictEqual({ kind: 'no answer', error: new Error('broken') });
});

test('it returns no answer after 10 s and aborts the signal of a hook that hangs', async () => {
  const ctx = setupTest();
  const signals: AbortSignal[] = [];

  const asked = askHook(
    (signal) => {
      signals.push(signal);

      return new Promise(() => {});
    },
    { startTimer: ctx.startTimer },
  );

  ctx.timers[0]?.fire();

  const reply = await asked;

  expect([reply, ctx.timers[0]?.delayMs, signals.map((signal) => signal.aborted)]).toStrictEqual([
    { kind: 'no answer', error: new Error('the hook gave no answer in 10 s') },
    10_000,
    [true],
  ]);
});

test('it returns no answer and aborts the signal of the hook when the caller cancels', async () => {
  const ctx = setupTest();

  const caller = new AbortController();

  const signals: AbortSignal[] = [];

  const asked = askHook(
    (signal) => {
      signals.push(signal);

      return new Promise(() => {});
    },
    { startTimer: ctx.startTimer, cancelled: caller.signal },
  );

  caller.abort();

  const reply = await asked;

  expect([reply, signals.map((signal) => signal.aborted)]).toStrictEqual([
    { kind: 'no answer', error: new Error('the wait for the hook was cancelled') },
    [true],
  ]);
});

test('it never asks the hook when the caller cancelled already', async () => {
  const ctx = setupTest();
  const hook = mock(() => Promise.resolve('ready'));

  const reply = await askHook(hook, {
    startTimer: ctx.startTimer,
    cancelled: AbortSignal.abort(),
  });

  expect(reply.kind).toBe('no answer');
  expect(hook).not.toHaveBeenCalled();
});
