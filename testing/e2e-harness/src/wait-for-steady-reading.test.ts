import { expect, test } from 'bun:test';
import { waitForSteadyReading } from './wait-for-steady-reading';

function setupTest(readings: readonly number[]) {
  const queue = [...readings];

  return {
    read: () => {
      const value = queue.shift();

      if (value === undefined) {
        throw new Error('no readings left');
      }

      return Promise.resolve(value);
    },
    countUnread: () => queue.length,
  };
}

test('#waitForSteadyReading resolves with the first reading that repeats the one before it', async () => {
  const ctx = setupTest([72, 76, 80, 80, 84]);

  const value = await waitForSteadyReading('the pool pages', ctx.read, {
    sleep: () => Promise.resolve(),
  });

  expect({ value, unread: ctx.countUnread() }).toStrictEqual({ value: 80, unread: 1 });
});

test('#waitForSteadyReading reads at least twice, even for a count that starts steady', async () => {
  const ctx = setupTest([0, 0]);

  const value = await waitForSteadyReading('the pool pages', ctx.read, {
    sleep: () => Promise.resolve(),
  });

  expect({ value, unread: ctx.countUnread() }).toStrictEqual({ value: 0, unread: 0 });
});

test('#waitForSteadyReading names the count and its last two readings once the deadline passes', async () => {
  const clock = { nowMs: 0 };
  const ctx = setupTest([1, 2, 3, 4]);

  const waiting = waitForSteadyReading('the pool pages', ctx.read, {
    intervalMs: 10,
    timeoutMs: 25,
    now: () => clock.nowMs,
    sleep: (durationMs) => {
      clock.nowMs += durationMs;

      return Promise.resolve();
    },
  });

  await expect(waiting).rejects.toThrow(/the pool pages to stop moving.*read 3, after 2/su);
});
