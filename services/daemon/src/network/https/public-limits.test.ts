import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { createPublicLimits } from './public-limits';

test('it refuses a wake once the imp spent its bucket, and allows one again as the clock refills it', () => {
  const clock = createFakeClock({ startMs: Date.UTC(2026, 0, 1) });
  const limits = createPublicLimits(clock.now);
  const spent = Array.from({ length: 10 }, () => limits.tryWake('imp-a'));

  expect(spent).toStrictEqual(Array.from({ length: 10 }, () => true));
  expect(limits.tryWake('imp-a')).toBeFalse();

  clock.advance(5999);

  expect(limits.tryWake('imp-a')).toBeFalse();

  clock.advance(1);

  expect(limits.tryWake('imp-a')).toBeTrue();
  expect(limits.tryWake('imp-a')).toBeFalse();
});

test('it counts a failure bucket on its own refill, apart from the wake bucket', () => {
  const clock = createFakeClock({ startMs: Date.UTC(2026, 0, 1) });
  const limits = createPublicLimits(clock.now);

  Array.from({ length: 20 }, () => limits.tryFail('imp-a'));

  expect(limits.tryFail('imp-a')).toBeFalse();
  expect(limits.tryWake('imp-a')).toBeTrue();

  clock.advance(3000);

  expect(limits.tryFail('imp-a')).toBeTrue();
});
