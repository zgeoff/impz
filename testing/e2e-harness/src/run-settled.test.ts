import { expect, test } from 'bun:test';
import { toSettledResult } from '@zgeoff/std';
import { runSettled } from './run-settled';

test('it returns each task result in order', async () => {
  const results = await runSettled([Promise.resolve(1), Promise.resolve('two')]);

  expect(results).toStrictEqual([1, 'two']);
});

test('it rejects with the failure that came first in time, not first in the list', async () => {
  const listedFirst = Promise.withResolvers<void>();
  const failedFirst = Promise.reject(new Error('the second task failed first'));
  const running = toSettledResult(runSettled([listedFirst.promise, failedFirst]));

  await new Promise((resolve) => {
    setImmediate(resolve);
  });

  listedFirst.reject(new Error('the first task failed later'));

  const result = await running;

  expect(result).toStrictEqual({
    status: 'rejected',
    reason: new Error('the second task failed first'),
  });
});

test('it rejects with the first failure only once every task has settled', async () => {
  const events: string[] = [];
  const late = Promise.withResolvers<void>();
  const failed = Promise.reject(new Error('the first task failed'));
  const running = runSettled([failed, late.promise]);

  const settled = (async () => {
    const result = await toSettledResult(running);

    events.push('settled');

    return result;
  })();

  // A macrotask turn runs every queued microtask, so a run that didn't wait would settle here.
  await new Promise((resolve) => {
    setImmediate(resolve);
  });

  events.push('late task done');
  late.resolve();

  const result = await settled;

  expect({ result, events }).toStrictEqual({
    result: { status: 'rejected', reason: new Error('the first task failed') },
    events: ['late task done', 'settled'],
  });
});
