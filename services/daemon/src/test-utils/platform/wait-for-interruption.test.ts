import { expect, test } from 'bun:test';
import { waitForInterruption } from './wait-for-interruption';

test('it returns at the interruption while the original caller stays parked', async () => {
  const caller = Promise.withResolvers<void>();

  await waitForInterruption(Promise.resolve(), caller.promise);

  expect(Bun.peek.status(caller.promise)).toBe('pending');
});

test('it rejects a normal reply before the interruption', async () => {
  const stop = Promise.withResolvers<void>();

  await expect(waitForInterruption(stop.promise, Promise.resolve())).rejects.toThrow(
    'the caller finished before impd reached the interruption',
  );
});

test('it reports the original error if the caller fails before the interruption', async () => {
  const stop = Promise.withResolvers<void>();

  const error = new Error('the operation could not start');

  await expect(waitForInterruption(stop.promise, Promise.reject(error))).rejects.toBe(error);
});
