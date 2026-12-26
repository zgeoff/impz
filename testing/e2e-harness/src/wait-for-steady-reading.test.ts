import { expect, test } from 'bun:test';
import { waitForSteadyReading } from './wait-for-steady-reading';

function setupTest() {
  const readings: number[] = [];
  const clock = { nowMs: 0 };

  return {
    readings,
    read: () => {
      const value = readings.shift();

      if (value === undefined) {
        throw new Error('no readings left');
      }

      return Promise.resolve(value);
    },
    now: () => clock.nowMs,
    sleep: (durationMs: number) => {
      clock.nowMs += durationMs;

      return Promise.resolve();
    },
  };
}

test('#waitForSteadyReading resolves with the first reading that repeats the one before it', async () => {
  const ctx = setupTest();

  ctx.readings.push(72, 76, 80, 80, 84);

  const value = await waitForSteadyReading('the pool pages', ctx.read, { sleep: ctx.sleep });

  expect({ value, unread: ctx.readings }).toStrictEqual({ value: 80, unread: [84] });
});

test('#waitForSteadyReading reads at least twice, even for a count that starts steady', async () => {
  const ctx = setupTest();

  ctx.readings.push(0, 0);

  const value = await waitForSteadyReading('the pool pages', ctx.read, { sleep: ctx.sleep });

  expect({ value, unread: ctx.readings }).toStrictEqual({ value: 0, unread: [] });
});

test('#waitForSteadyReading names the count and its last two readings once the deadline passes', async () => {
  const ctx = setupTest();

  ctx.readings.push(1, 2, 3, 4);

  const waiting = waitForSteadyReading('the pool pages', ctx.read, {
    intervalMs: 10,
    timeoutMs: 25,
    now: ctx.now,
    sleep: ctx.sleep,
  });

  await expect(waiting).rejects.toThrow(/the pool pages to stop moving.*read 3, after 2/su);
});

test('#waitForSteadyReading says it had no reading before the only one, when the deadline passes after it', async () => {
  const ctx = setupTest();

  ctx.readings.push(7);

  const waiting = waitForSteadyReading('the pool pages', ctx.read, {
    intervalMs: 10,
    timeoutMs: 5,
    now: ctx.now,
    sleep: ctx.sleep,
  });

  await expect(waiting).rejects.toThrow(
    /the pool pages to stop moving.*read 7, after no reading/su,
  );
});
