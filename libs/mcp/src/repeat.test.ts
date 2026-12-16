import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { buildClockRepeat } from './repeat';

test('it ticks each time the clock has moved the duration', () => {
  const clock = createFakeClock();
  const ticks: string[] = [];

  buildClockRepeat(clock)(1000, () => {
    ticks.push('tick');
  });

  clock.advance(999);

  expect(ticks).toStrictEqual([]);

  clock.advance(2001);

  expect(ticks).toStrictEqual(['tick', 'tick', 'tick']);
});

test('it ticks no more once cancelled', () => {
  const clock = createFakeClock();
  const ticks: string[] = [];

  const cancel = buildClockRepeat(clock)(1000, () => {
    ticks.push('tick');
  });

  clock.advance(1000);

  cancel();

  clock.advance(5000);

  expect(ticks).toStrictEqual(['tick']);
});

test('it ticks no more when a tick cancels it', () => {
  const clock = createFakeClock();
  const ticks: string[] = [];

  const cancel = buildClockRepeat(clock)(1000, () => {
    ticks.push('tick');

    cancel();
  });

  clock.advance(5000);

  expect(ticks).toStrictEqual(['tick']);
});
