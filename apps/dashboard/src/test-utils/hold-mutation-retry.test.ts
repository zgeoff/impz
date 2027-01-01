import { expect, onTestFinished, test } from 'bun:test';
import { MutationObserver, QueryClient } from '@tanstack/react-query';
import { waitFor } from '@zgeoff/testing';
import { holdMutationRetry } from './hold-mutation-retry';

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

test('it holds only the next mutation at its retry and delivers it once on release', async () => {
  const ctx = setupTest();
  const paused = holdMutationRetry(ctx.client);
  const result = ctx.create.mutate();

  const retry = await waitFor(() => paused);

  const other = new MutationObserver(ctx.client, { mutationFn: () => Promise.resolve('saved') });

  const saved = await other.mutate();

  const before = { attempts: [...ctx.attempts], paused: ctx.create.getCurrentResult().isPaused };

  await retry.resume();

  const answer = await result;

  expect({ delay: retry.delay, saved, before, answer, attempts: ctx.attempts }).toStrictEqual({
    delay: 2000,
    saved: 'saved',
    before: { attempts: ['create'], paused: true },
    answer: 'created',
    attempts: ['create', 'create'],
  });
});
