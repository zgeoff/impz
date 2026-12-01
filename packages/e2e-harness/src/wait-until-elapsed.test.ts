import { expect, jest, onTestFinished, test } from 'bun:test';
import { waitUntilElapsed } from './wait-until-elapsed';

function setupTest() {
  jest.useFakeTimers();

  onTestFinished(() => {
    jest.useRealTimers();
  });

  // Bun's fake timers fake Bun.sleep too, so turns of the promise queue are the only way to
  // let the wait's attempt run between two moves of the clock.
  return {
    passTime: async (durationMs: number) => {
      for (let turn = 0; turn < 20; turn += 1) {
        await Promise.resolve();
      }

      jest.advanceTimersByTime(durationMs);

      for (let turn = 0; turn < 20; turn += 1) {
        await Promise.resolve();
      }
    },
  };
}

test('#waitUntilElapsed stays pending until the dwell has passed', async () => {
  const ctx = setupTest();
  const waiting = waitUntilElapsed(250);

  await ctx.passTime(100);
  await ctx.passTime(100);
  await ctx.passTime(49);

  expect(Bun.peek.status(waiting)).toBe('pending');
});

test('#waitUntilElapsed resolves once the dwell has passed', async () => {
  const ctx = setupTest();
  const waiting = waitUntilElapsed(250);

  await ctx.passTime(100);
  await ctx.passTime(100);
  await ctx.passTime(100);
  await ctx.passTime(100);

  expect(Bun.peek.status(waiting)).toBe('fulfilled');
});
