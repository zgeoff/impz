import { expect, test } from 'bun:test';
import * as z from 'zod';
import { waitFor } from './wait-for';

test('it resolves with the value of an attempt that succeeds at once', async () => {
  const value = await waitFor('the answer', () => 42);

  expect(value).toBe(42);
});

test('it retries until the attempt stops throwing and resolves with its value', async () => {
  let attempts = 0;

  const value = await waitFor(
    'readiness',
    () => {
      attempts += 1;

      if (attempts < 3) {
        throw new Error('not ready yet');
      }

      return 'done';
    },
    { sleep: () => Promise.resolve() },
  );

  expect(value).toBe('done');
});

test('it waits the interval between retries', async () => {
  let attempts = 0;
  const waits: number[] = [];

  await waitFor(
    'readiness',
    () => {
      attempts += 1;

      if (attempts < 3) {
        throw new Error('not ready yet');
      }
    },
    {
      intervalMs: 25,
      sleep: (durationMs) => {
        waits.push(durationMs);

        return Promise.resolve();
      },
    },
  );

  expect(waits).toStrictEqual([25, 25]);
});

test('it names what it waited for and the last failure once the deadline passes', async () => {
  const clock = { nowMs: 1000 };
  let attempts = 0;

  const pending = waitFor(
    'the flaky thing',
    () => {
      attempts += 1;
      throw new Error(`attempt ${String(attempts)} failed`);
    },
    {
      intervalMs: 20,
      timeoutMs: 60,
      now: () => clock.nowMs,
      sleep: (durationMs) => {
        clock.nowMs += durationMs;

        return Promise.resolve();
      },
    },
  );

  await expect(pending).rejects.toThrowWithMessage(
    Error,
    'timed out after 60 ms waiting for the flaky thing: attempt 3 failed',
  );
});

test('it fails at once with the parse error when an answer has another shape', async () => {
  let attempts = 0;

  const pending = waitFor(
    'the greenhouse list',
    () => {
      attempts += 1;

      return z.array(z.string()).parse({ greenhouses: [] });
    },
    { intervalMs: 10, timeoutMs: 50 },
  );

  await expect(pending).rejects.toThrowWithMessage(
    Error,
    /^cannot parse what was read for the greenhouse list: [\s\S]*expected array, received object/v,
  );

  expect(attempts).toBe(1);
});

test('it fails at once with the parse error when an answer is not JSON', async () => {
  let attempts = 0;

  const pending = waitFor(
    'the greenhouse list',
    () => {
      attempts += 1;

      const answer: unknown = JSON.parse('NAME  STATE');

      return answer;
    },
    { intervalMs: 10, timeoutMs: 50 },
  );

  await expect(pending).rejects.toThrowWithMessage(
    Error,
    /^cannot parse what was read for the greenhouse list: JSON Parse error/v,
  );

  expect(attempts).toBe(1);
});
