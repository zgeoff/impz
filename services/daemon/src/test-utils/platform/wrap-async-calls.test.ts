import { expect, test } from 'bun:test';
import { wrapAsyncCalls } from './wrap-async-calls';

test('it hands each named call to the wrapper with its answer, and leaves the others alone', async () => {
  const calls: string[] = [];

  const target = {
    kind: 'disk',
    grow: (size: number) => Promise.resolve(size * 2),
    remove: () => Promise.resolve('removed'),
  };

  const wrapped = wrapAsyncCalls(target, ['grow'], async (method, run) => {
    calls.push(`before ${method}`);

    const answer = await run();

    calls.push(`after ${method}`);

    return answer;
  });

  expect({
    kind: wrapped.kind,
    grown: await wrapped.grow(4),
    removed: await wrapped.remove(),
    calls,
  }).toStrictEqual({
    kind: 'disk',
    grown: 8,
    removed: 'removed',
    calls: ['before grow', 'after grow'],
  });
});
