import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { readShares } from './read-shares';

test('it gives every part two seconds together and reports failures in registration order', async () => {
  const clock = createFakeClock();
  const pending = Promise.withResolvers<number>();

  const result = readShares(clock, [
    { name: 'slow', read: () => pending.promise },
    { name: 'first', read: () => Promise.resolve(1) },
    {
      name: 'broken',
      read: () => {
        throw new Error('failed');
      },
    },
    { name: 'last', read: () => Promise.resolve(2) },
  ]);

  await waitFor(() => {
    expect(clock.countPending()).toBe(1);
  });

  clock.advance(2000);

  const answer = await result;

  pending.resolve(3);

  expect(answer).toStrictEqual({ values: [1, 2], missing: ['slow', 'broken'] });
});

test('it drops a slow answer when the event loop has not yet run the timer', async () => {
  const clock = createFakeClock();
  let nowMs = 0;

  const answer = await readShares({ now: () => nowMs, schedule: clock.schedule }, [
    {
      name: 'slow',
      read: () => {
        nowMs = 2001;

        return Promise.resolve('old');
      },
    },
  ]);

  expect(answer).toStrictEqual({ values: [], missing: ['slow'] });
});
