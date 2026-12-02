import { expect, test } from 'bun:test';
import type { Fallback } from '@impz/api';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { formatExplain } from './format-explain';

test('#formatExplain says a running imp with no cold boot reason restored from memory', () => {
  const { coldBootReason, fallback, ...imp } = buildMockImp({ name: 'web', state: 'running' });

  expect(formatExplain(imp).split('\n')).toStrictEqual([
    'name        web',
    'state       running',
    'last boot   restored from memory',
  ]);
});

test('#formatExplain says a running imp with a cold boot reason booted cold', () => {
  const { fallback, ...imp } = buildMockImp({
    name: 'web',
    state: 'running',
    coldBootReason: 'no snapshot it can load',
  });

  expect(formatExplain(imp).split('\n')).toStrictEqual([
    'name        web',
    'state       running',
    'last boot   cold boot: no snapshot it can load',
  ]);
});

test('#formatExplain says a sleeping imp with a cold boot reason wakes cold', () => {
  const { fallback, ...imp } = buildMockImp({
    name: 'web',
    state: 'sleeping',
    coldBootReason: 'firecracker changed',
  });

  expect(formatExplain(imp).split('\n')).toContain('next boot   cold boot: firecracker changed');
});

test.each<[string, Fallback, string[]]>([
  [
    'none',
    { reason: { code: 'none' }, atMs: 1_767_323_045_000, isMemoryKept: false },
    ['fallback    none', 'at          2026-01-02T03:04:05.000Z', 'memory kept no'],
  ],
  [
    'incompatible',
    {
      reason: { code: 'incompatible', part: 'guestKernel', was: '6.1.1', now: '6.1.2' },
      atMs: 1_767_323_045_000,
      isMemoryKept: true,
    },
    [
      'fallback    incompatible',
      'part        guestKernel',
      'was         6.1.1',
      'now         6.1.2',
      'at          2026-01-02T03:04:05.000Z',
      'memory kept yes',
    ],
  ],
  [
    'no-room',
    {
      reason: { code: 'no-room', detail: 'needs 512 MiB' },
      atMs: 1_767_323_045_000,
      isMemoryKept: true,
    },
    [
      'fallback    no-room',
      'detail      needs 512 MiB',
      'at          2026-01-02T03:04:05.000Z',
      'memory kept yes',
    ],
  ],
  [
    'load-failed',
    {
      reason: { code: 'load-failed', detail: 'killed while loading', isOomKill: true },
      atMs: 1_767_323_045_000,
      isMemoryKept: false,
    },
    [
      'fallback    load-failed',
      'detail      killed while loading',
      'oom kill    yes',
      'at          2026-01-02T03:04:05.000Z',
      'memory kept no',
    ],
  ],
  [
    'wrong-guest',
    {
      reason: { code: 'wrong-guest', detail: 'another agent answered' },
      atMs: 1_767_323_045_000,
      isMemoryKept: true,
    },
    [
      'fallback    wrong-guest',
      'detail      another agent answered',
      'at          2026-01-02T03:04:05.000Z',
      'memory kept yes',
    ],
  ],
])('#formatExplain shows a %s fallback', (_code, fallback, rows) => {
  const imp = buildMockImp({
    name: 'web',
    state: 'running',
    coldBootReason: 'memory unusable',
    fallback,
  });

  expect(formatExplain(imp).split('\n').slice(3)).toStrictEqual(rows);
});
