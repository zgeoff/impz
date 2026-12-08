import { expect, test } from 'bun:test';
import { createStubStartTimer } from './create-stub-start-timer';

test('it keeps a started timer waiting until the test fires it or its owner cancels it', () => {
  const timers = createStubStartTimer();
  const fired: string[] = [];

  timers.startTimer(() => {
    fired.push('first');
  }, 10);

  const cancelSecond = timers.startTimer(() => {
    fired.push('second');
  }, 20);

  cancelSecond();

  const waiting = timers.readWaiting();

  waiting[0]?.fire();

  expect({ durations: waiting.map((timer) => timer.durationMs), fired }).toStrictEqual({
    durations: [10],
    fired: ['first'],
  });
});
