import { expect, onTestFinished, test } from 'bun:test';
import { MutationObserver, QueryClient } from '@tanstack/react-query';
import { waitFor } from '@zgeoff/testing';
import { pauseMutationRetry } from './pause-mutation-retry';

function setupTest() {
  const client = new QueryClient();

  onTestFinished(() => {
    client.clear();
  });

  const attempts: string[] = [];

  const create = new MutationObserver(client, {
    mutationFn: () => {
      attempts.push('create');

      return attempts.length === 1
        ? Promise.reject(new TypeError('connection lost'))
        : Promise.resolve('created');
    },
    retry: 1,
    retryDelay: 2000,
  });

  return { client, attempts, create };
}

test('it pauses only the next mutation while a second mutation retries successfully', async () => {
  const ctx = setupTest();
  const paused = pauseMutationRetry(ctx.client);
  const result = ctx.create.mutate();

  const retry = await waitFor(() => paused);

  const saves: string[] = [];

  const other = new MutationObserver(ctx.client, {
    mutationFn: () => {
      saves.push('save');

      return saves.length === 1
        ? Promise.reject(new TypeError('connection lost'))
        : Promise.resolve('saved');
    },
    retry: 1,
    retryDelay: 0,
  });

  const blocked = Promise.withResolvers<string>();

  const unsubscribe = other.subscribe((state) => {
    if (state.isPaused) {
      blocked.resolve('paused');
    }
  });

  onTestFinished(unsubscribe);

  const saved = await Promise.race([other.mutate(), blocked.promise]);

  const before = {
    attempts: [...ctx.attempts],
    paused: ctx.create.getCurrentResult().isPaused,
    saved,
    saves: [...saves],
  };

  await retry.resume();

  const answer = await result;

  expect({ delay: retry.delay, before, answer, attempts: ctx.attempts }).toStrictEqual({
    delay: 2000,
    before: { attempts: ['create'], paused: true, saved: 'saved', saves: ['save', 'save'] },
    answer: 'created',
    attempts: ['create', 'create'],
  });
});
