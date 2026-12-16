import { expect, test } from 'bun:test';
import type { Fallback } from '@impz/api';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { buildMockImpChanged } from '@impz/api/test-utils/build-mock-imp-changed';
import { pickLastBoot } from './pick-last-boot';

test('#pickLastBoot keeps the previous boot when the events hold none of the imp', () => {
  const events = [
    buildMockImpChanged({ reason: 'woke', imp: buildMockImp({ id: 'imp-other', name: 'other' }) }),
    buildMockImpChanged({ reason: 'slept', imp: buildMockImp({ id: 'imp-web', name: 'web' }) }),
  ];

  expect(pickLastBoot(events, 'imp-web', { cause: 'restored' })).toStrictEqual({
    cause: 'restored',
  });
});

test('#pickLastBoot says a booted event with no reason is a cold boot', () => {
  const events = [
    buildMockImpChanged({ reason: 'booted', imp: buildMockImp({ id: 'imp-web', name: 'web' }) }),
  ];

  expect(pickLastBoot(events, 'imp-web', { cause: 'unknown' })).toStrictEqual({ cause: 'cold' });
});

test('#pickLastBoot says a woke event after a booted event is a restore', () => {
  const imp = buildMockImp({ id: 'imp-web', name: 'web' });

  const events = [
    buildMockImpChanged({ reason: 'booted', imp }),
    buildMockImpChanged({ reason: 'woke', imp }),
  ];

  expect(pickLastBoot(events, 'imp-web', { cause: 'unknown' })).toStrictEqual({
    cause: 'restored',
  });
});

test('#pickLastBoot says a booted event after a woke event is a cold boot with its reason and fallback', () => {
  const imp = buildMockImp({ id: 'imp-web', name: 'web' });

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

  expect(pickLastBoot(events, 'imp-web', { cause: 'unknown' })).toStrictEqual({
    cause: 'cold',
    reason: 'memory unusable',
    fallback,
  });
});

test('#pickLastBoot ignores the boot of an imp that shares the name in another project', () => {
  const events = [
    buildMockImpChanged({
      reason: 'booted',
      imp: buildMockImp({ id: 'imp-shop', name: 'pr-142', project: 'shop' }),
    }),
  ];

  expect(pickLastBoot(events, 'imp-plain', { cause: 'unknown' })).toStrictEqual({
    cause: 'unknown',
  });
});

test.each([
  {
    title: 'a plain wake restores from memory',
    event: { reason: 'woke' },
    boot: { cause: 'restored' },
  },
  {
    title: "a fork's first wake names the fork",
    event: { reason: 'woke', detail: { restoredFrom: 'fork' } },
    boot: { cause: 'restored', restoredFrom: 'fork' },
  },
  {
    title: 'a plain boot is cold',
    event: { reason: 'booted' },
    boot: { cause: 'cold' },
  },
  {
    title: 'a template restore stays a cold boot and names the template',
    event: { reason: 'booted', detail: { restoredFrom: 'template' } },
    boot: { cause: 'cold', restoredFrom: 'template' },
  },
  {
    title: 'a boot that fell back keeps the reason and no restoredFrom',
    event: { reason: 'booted', detail: { coldBootReason: 'memory unusable' } },
    boot: { cause: 'cold', reason: 'memory unusable' },
  },
] as const)('#pickLastBoot reads $title', (row) => {
  const imp = buildMockImp({ id: 'imp-web', name: 'web' });

  expect(
    pickLastBoot([buildMockImpChanged({ ...row.event, imp })], 'imp-web', { cause: 'unknown' }),
  ).toStrictEqual(row.boot);
});
