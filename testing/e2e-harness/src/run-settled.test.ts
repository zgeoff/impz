import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { toSettledResult } from '@zgeoff/std';
import { runSettled } from './run-settled';

function setupTest() {
  const printed = spyOn(console, 'error').mockImplementation(() => {});

  onTestFinished(() => {
    printed.mockRestore();
  });

  return { printed };
}

test('it returns each task result in input order when the tasks finish out of order', async () => {
  const first = Promise.withResolvers<number>();
  const running = runSettled([() => first.promise, () => Promise.resolve('two')]);

  // A macrotask turn runs every queued microtask, so the second task has finished by now.
  await new Promise((resolve) => {
    setImmediate(resolve);
  });

  first.resolve(1);

  const results = await running;

  expect(results).toStrictEqual([1, 'two']);
});

test('it rejects with the failure that came first in time, not first in the list', async () => {
  setupTest();

  const listedFirst = Promise.withResolvers<void>();
  const listedSecond = Promise.withResolvers<void>();

  const running = toSettledResult(
    runSettled([() => listedFirst.promise, () => listedSecond.promise]),
  );

  listedSecond.reject(new Error('the second task failed first'));
  listedFirst.reject(new Error('the first task failed later'));

  const result = await running;

  expect(result).toStrictEqual({
    status: 'rejected',
    reason: new Error('the second task failed first'),
  });
});

test('it prints the first failure at once, and rejects only once every task has settled', async () => {
  const ctx = setupTest();
  const events: string[] = [];
  const late = Promise.withResolvers<void>();

  const running = runSettled([
    () => Promise.reject(new Error('the first task failed')),
    () => late.promise,
  ]);

  const settled = (async () => {
    const result = await toSettledResult(running);

    events.push('settled');

    return result;
  })();

  // A macrotask turn runs every queued microtask, so a step that didn't wait would have settled.
  await new Promise((resolve) => {
    setImmediate(resolve);
  });

  events.push(`printed ${String(ctx.printed.mock.calls.length)}`);
  late.resolve();

  const result = await settled;

  expect({ result, events, printed: ctx.printed.mock.calls }).toStrictEqual({
    result: { status: 'rejected', reason: new Error('the first task failed') },
    events: ['printed 1', 'settled'],
    printed: [['    a parallel step failed, waiting for the others: Error: the first task failed']],
  });
});

test('it starts each task once', async () => {
  const started: string[] = [];

  const results = await runSettled([
    () => {
      started.push('one');

      return Promise.resolve(1);
    },
    () => {
      started.push('two');

      return Promise.resolve(2);
    },
  ]);

  expect({ results, started }).toStrictEqual({ results: [1, 2], started: ['one', 'two'] });
});
