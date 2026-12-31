import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { createBuildSlots } from './build-slots';

test('it gives a slot while fewer builds than the limit run', () => {
  const slots = createBuildSlots(2);

  slots.claim();

  expect(slots.claim()).toBeFunction();
});

test('it refuses a slot when all are taken, and says when to try again', () => {
  const slots = createBuildSlots(2);

  slots.claim();
  slots.claim();

  expect(slots.claim()).toStrictEqual({
    kind: 'refused',
    code: 'TOO_MANY_REQUESTS',
    message: '2 image builds are already uploading or running; try again in 60 s',
    data: { retryAfterS: 60 },
  });
});

test('it gives a slot again once a build releases its own', () => {
  const slots = createBuildSlots(1);
  const release = slots.claim();

  invariant(typeof release === 'function');
  release();

  expect(slots.claim()).toBeFunction();
});

test('it holds four slots by default', () => {
  const slots = createBuildSlots();

  slots.claim();
  slots.claim();
  slots.claim();
  slots.claim();

  expect(slots.claim()).toMatchObject({ code: 'TOO_MANY_REQUESTS' });
});
