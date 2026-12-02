import { expect, test } from 'bun:test';
import type { Fallback } from '@impz/api';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { buildMockImpChanged } from '@impz/api/test-utils/build-mock-imp-changed';
import { pickLastBoot } from './pick-last-boot';

test('#pickLastBoot keeps the previous boot when the events hold none of the imp', () => {
  const events = [
    buildMockImpChanged({ reason: 'woke', imp: buildMockImp({ name: 'other' }) }),
    buildMockImpChanged({ reason: 'slept', imp: buildMockImp({ name: 'web' }) }),
  ];

  expect(pickLastBoot(events, 'web', { cause: 'restored' })).toStrictEqual({ cause: 'restored' });
});

test('#pickLastBoot says a booted event with no reason is a cold boot', () => {
  const events = [buildMockImpChanged({ reason: 'booted', imp: buildMockImp({ name: 'web' }) })];

  expect(pickLastBoot(events, 'web', { cause: 'unknown' })).toStrictEqual({ cause: 'cold' });
});

test('#pickLastBoot says a woke event after a booted event is a restore', () => {
  const imp = buildMockImp({ name: 'web' });

  const events = [
    buildMockImpChanged({ reason: 'booted', imp }),
    buildMockImpChanged({ reason: 'woke', imp }),
  ];

  expect(pickLastBoot(events, 'web', { cause: 'unknown' })).toStrictEqual({ cause: 'restored' });
});

test('#pickLastBoot says a booted event after a woke event is a cold boot with its reason and fallback', () => {
  const imp = buildMockImp({ name: 'web' });

  const fallback: Fallback = {
    reason: { code: 'no-room', detail: 'needs 512 MiB' },
    atMs: 1_767_323_045_000,
    isMemoryKept: true,
  };

  const events = [
    buildMockImpChanged({ reason: 'woke', imp }),
    buildMockImpChanged({
      reason: 'booted',
      imp,
      detail: { coldBootReason: 'memory unusable', fallback },
    }),
  ];

  expect(pickLastBoot(events, 'web', { cause: 'unknown' })).toStrictEqual({
    cause: 'cold',
    reason: 'memory unusable',
    fallback,
  });
});
