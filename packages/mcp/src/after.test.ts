import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { buildClockAfter } from './after';

test('it fires once the clock has moved the delay', () => {
  const clock = createFakeClock();
  const fired: string[] = [];

  buildClockAfter(clock)(20, () => {
    fired.push('late');
  });

  clock.advance(19);

  expect(fired).toStrictEqual([]);

  clock.advance(1);

  expect(fired).toStrictEqual(['late']);
});

test('it fires only once', () => {
  const clock = createFakeClock();
  const fired: string[] = [];

  buildClockAfter(clock)(5, () => {
    fired.push('late');
  });

  clock.advance(50);

  expect(fired).toStrictEqual(['late']);
});

test('it never fires once cancelled', () => {
  const clock = createFakeClock();
  const fired: string[] = [];

  const cancel = buildClockAfter(clock)(5, () => {
    fired.push('late');
  });

  cancel();

  clock.advance(50);

  expect(fired).toStrictEqual([]);
});
