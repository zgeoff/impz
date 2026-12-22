import { expect, test } from 'bun:test';
import { createEndWatchedStream } from './create-end-watched-stream';

function setupTest(chunks: readonly string[]) {
  const ended: string[] = [];

  const encoder = new TextEncoder();

  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }

      controller.close();
    },
  });

  return {
    ended,
    watch: (onEnd?: () => Promise<void>) =>
      createEndWatchedStream(body, async () => {
        ended.push('end');

        await onEnd?.();
      }),
  };
}

test('it passes every byte through and calls onEnd once the body ends', async () => {
  const ctx = setupTest(['ab', 'cd']);

  const text = await new Response(ctx.watch()).text();

  expect({ text, ended: ctx.ended }).toStrictEqual({ text: 'abcd', ended: ['end'] });
});

test('it never calls onEnd for a body that the reader cancels', async () => {
  const ctx = setupTest(['ab', 'cd']);
  const reader = ctx.watch().getReader();

  await reader.read();
  await reader.cancel();

  expect(ctx.ended).toStrictEqual([]);
});

test('it fails the stream when onEnd fails, so the end is never taken as complete', async () => {
  const ctx = setupTest(['ab']);

  const reading = new Response(ctx.watch(() => Promise.reject(new Error('not recorded')))).text();

  await expect(reading).rejects.toThrow('not recorded');

  await Promise.allSettled([reading]);
});
