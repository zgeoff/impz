import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { createStubStartTimer } from '../../test-utils/imp-ops/create-stub-start-timer';
import { createIdleBody } from './create-idle-body';

function setupTest(source: ReadableStream<Uint8Array>) {
  const timers = createStubStartTimer();
  const aborted: Error[] = [];

  const body = createIdleBody(source, {
    delayMs: 60_000,
    startTimer: timers.startTimer,
    buildError: () => new Error('no byte arrived'),
    abort: (error) => {
      aborted.push(error);
    },
  });

  return { timers, aborted, body };
}

test('it passes the chunks of its source on in order and ends with it', async () => {
  const ctx = setupTest(
    new ReadableStream({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode('one '));
        controller.enqueue(new TextEncoder().encode('two'));
        controller.close();
      },
    }),
  );

  const text = await new Response(ctx.body).text();

  expect(text).toBe('one two');
});

test('it cancels the timer of a read that a byte answered', async () => {
  const ctx = setupTest(
    new ReadableStream({
      start: (controller) => {
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    }),
  );

  await new Response(ctx.body).arrayBuffer();

  expect(ctx.timers.readWaiting()).toStrictEqual([]);
});

test('it fails the body and aborts its request when a read waits for the whole delay', async () => {
  const ctx = setupTest(new ReadableStream({ pull: () => new Promise(() => {}) }));

  const reading = new Response(ctx.body).arrayBuffer();

  await waitFor(() => {
    expect(ctx.timers.readWaiting()).toHaveLength(1);
  });

  const [timer] = ctx.timers.readWaiting();

  timer?.fire();

  await expect(reading).rejects.toThrow('no byte arrived');

  await Promise.allSettled([reading]);

  expect({
    delays: ctx.timers.started.map((started) => started.durationMs),
    aborted: ctx.aborted.map((error) => error.message),
  }).toStrictEqual({ delays: [60_000], aborted: ['no byte arrived'] });
});
