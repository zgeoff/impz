import { expect, test } from 'bun:test';
import type { Fallback } from '@impz/api';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { buildExplanation } from './build-explanation';
import type { Explanation } from './build-explanation';
import { formatExplain } from './format-explain';

test('#formatExplain says a restored imp restored from memory', () => {
  const explanation: Explanation = {
    name: 'web',
    state: 'running',
    lastBoot: { cause: 'restored' },
  };

  expect(formatExplain(explanation).split('\n')).toStrictEqual([
    'name        web',
    'state       running',
    'last boot   restored from memory',
  ]);
});

test('#formatExplain says a cold boot with no reason booted cold', () => {
  const explanation: Explanation = {
    name: 'web',
    state: 'running',
    lastBoot: { cause: 'cold' },
  };

  expect(formatExplain(explanation).split('\n')).toStrictEqual([
    'name        web',
    'state       running',
    'last boot   cold boot',
  ]);
});

test('#formatExplain says a cold boot with a reason, and why', () => {
  const explanation: Explanation = {
    name: 'web',
    state: 'running',
    lastBoot: { cause: 'cold', reason: 'no snapshot it can load' },
  };

  expect(formatExplain(explanation).split('\n')).toStrictEqual([
    'name        web',
    'state       running',
    'last boot   cold boot: no snapshot it can load',
  ]);
});

test('#formatExplain says when the event log holds no boot of the imp', () => {
  const explanation: Explanation = {
    name: 'web',
    state: 'sleeping',
    lastBoot: { cause: 'unknown' },
  };

  expect(formatExplain(explanation).split('\n')).toStrictEqual([
    'name        web',
    'state       sleeping',
    "last boot   not in impd's event log",
  ]);
});

test('#formatExplain keeps the last boot of a sleeping imp beside its next boot', () => {
  const explanation: Explanation = {
    name: 'web',
    state: 'sleeping',
    lastBoot: { cause: 'restored' },
    nextBootReason: 'firecracker changed',
  };

  expect(formatExplain(explanation).split('\n')).toStrictEqual([
    'name        web',
    'state       sleeping',
    'last boot   restored from memory',
    'next boot   cold boot: firecracker changed',
  ]);
});

test('#formatExplain keeps a reason with a newline on one line', () => {
  const explanation: Explanation = {
    name: 'web',
    state: 'running',
    lastBoot: { cause: 'cold', reason: 'first\nsecond' },
  };

  expect(formatExplain(explanation).split('\n')).toStrictEqual([
    'name        web',
    'state       running',
    String.raw`last boot   cold boot: first\x0asecond`,
  ]);
});

test('#formatExplain keeps a fallback detail with a newline on one line', () => {
  const explanation: Explanation = {
    name: 'web',
    state: 'running',
    lastBoot: { cause: 'cold' },
    fallback: {
      reason: { code: 'no-room', detail: 'needs\n512 MiB' },
      atMs: 1_767_323_045_000,
      isMemoryKept: true,
    },
  };

  expect(formatExplain(explanation).split('\n')).toStrictEqual([
    'name        web',
    'state       running',
    'last boot   cold boot',
    'fallback    no-room',
    String.raw`detail      needs\x0a512 MiB`,
    'at          2026-01-02T03:04:05.000Z',
    'memory kept yes',
  ]);
});

test('#formatExplain keeps a fallback detail with a Unicode line separator on one line', () => {
  const explanation: Explanation = {
    name: 'web',
    state: 'running',
    lastBoot: { cause: 'cold' },
    fallback: {
      reason: { code: 'no-room', detail: 'first\u2028second\u2029third' },
      atMs: 1_767_323_045_000,
      isMemoryKept: true,
    },
  };

  expect(formatExplain(explanation).split(/\r\n|[\n\r\u2028\u2029\u0085]/u)).toStrictEqual([
    'name        web',
    'state       running',
    'last boot   cold boot',
    'fallback    no-room',
    String.raw`detail      first\u2028second\u2029third`,
    'at          2026-01-02T03:04:05.000Z',
    'memory kept yes',
  ]);
});

test('#formatExplain prints a fallback time past the Date range as the number sent', () => {
  const explanation: Explanation = {
    name: 'web',
    state: 'running',
    lastBoot: { cause: 'cold' },
    fallback: {
      reason: { code: 'none' },
      atMs: 8_640_000_000_000_001,
      isMemoryKept: false,
    },
  };

  expect(formatExplain(explanation).split('\n')).toStrictEqual([
    'name        web',
    'state       running',
    'last boot   cold boot',
    'fallback    none',
    'at          8640000000000001',
    'memory kept no',
  ]);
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
      reason: {
        code: 'incompatible',
        part: 'guestKernel',
        was: '6.1.1',
        now: '6.1.2',
      },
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
      reason: {
        code: 'load-failed',
        detail: 'killed while loading',
        isOomKill: true,
      },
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
  const explanation: Explanation = {
    name: 'web',
    state: 'running',
    lastBoot: { cause: 'cold', reason: 'memory unusable' },
    fallback,
  };

  expect(formatExplain(explanation).split('\n')).toStrictEqual([
    'name        web',
    'state       running',
    'last boot   cold boot: memory unusable',
    ...rows,
  ]);
});

test.each([
  {
    name: 'a pinned and an unpinned checkpoint, one still sealing',
    checkpoints: [
      { id: 'cp-b', isPinned: false, digest: null },
      { id: 'cp-a', label: 'clean', isPinned: true, digest: 'sha256:abc' },
    ],
    expected: [
      'checkpoints cp-b, not pinned, sealing',
      '            cp-a (clean), pinned, sha256:abc',
      'destroying  deletes the disk, cp-b; keeps cp-a',
    ],
  },
  {
    name: 'only unpinned checkpoints',
    checkpoints: [{ id: 'cp-b', isPinned: false, digest: 'sha256:def' }],
    expected: [
      'checkpoints cp-b, not pinned, sha256:def',
      'destroying  deletes the disk, cp-b; keeps no checkpoint',
    ],
  },
  {
    name: 'only a pinned checkpoint',
    checkpoints: [{ id: 'cp-a', isPinned: true, digest: 'sha256:abc' }],
    expected: ['checkpoints cp-a, pinned, sha256:abc', 'destroying  deletes the disk; keeps cp-a'],
  },
])('#formatExplain lists $name after the boot', (row) => {
  const explanation: Explanation = {
    name: 'web',
    state: 'running',
    lastBoot: { cause: 'restored' },
    checkpoints: row.checkpoints,
  };

  expect(formatExplain(explanation).split('\n').slice(3)).toStrictEqual([...row.expected]);
});

test('#formatExplain shows the project, owner and labels of an imp', () => {
  const explanation = buildExplanation(
    buildMockImp({
      name: 'pr-142',
      project: 'shop',
      labels: { tier: 'web', env: 'dev' },
      owner: { iss: 'host:h1', sub: 'token:t1' },
    }),
    { cause: 'restored' },
  );

  expect(formatExplain(explanation).split('\n').slice(0, 5)).toStrictEqual([
    'name        pr-142',
    'project     shop',
    'owner       token:t1 (host:h1)',
    'labels      tier=web env=dev',
    'state       running',
  ]);
});

test.each([
  {
    title: 'a plain wake',
    lastBoot: { cause: 'restored' },
    line: 'last boot   restored from memory',
  },
  {
    title: "a fork's first wake",
    lastBoot: { cause: 'restored', restoredFrom: 'fork' },
    line: 'last boot   restored from a memory fork, with a new identity',
  },
  { title: 'a plain cold boot', lastBoot: { cause: 'cold' }, line: 'last boot   cold boot' },
  {
    title: 'a template restore',
    lastBoot: { cause: 'cold', restoredFrom: 'template' },
    line: 'last boot   restored from a boot template',
  },
  {
    title: 'a template restore after a wake that could not load its memory',
    lastBoot: { cause: 'cold', reason: 'wake failed: load failed', restoredFrom: 'template' },
    line: 'last boot   restored from a boot template: wake failed: load failed',
  },
  {
    title: 'a cold boot with a fallback reason',
    lastBoot: { cause: 'cold', reason: 'memory unusable' },
    line: 'last boot   cold boot: memory unusable',
  },
] as const)('#formatExplain says $title', (row) => {
  const explanation: Explanation = { name: 'web', state: 'running', lastBoot: row.lastBoot };

  expect(formatExplain(explanation).split('\n')).toStrictEqual([
    'name        web',
    'state       running',
    row.line,
  ]);
});

test.each([
  {
    name: 'a sending imp',
    move: {
      kind: 'sending',
      ticketId: 't1',
      phase: 'fetched',
      outcome: 'pending',
      peer: 'host:b',
    } as const,
    line: 'move        ticket t1, phase fetched, outcome pending, to host:b',
  },
  {
    name: 'a sending imp whose sender recorded no receiver',
    move: {
      kind: 'sending',
      ticketId: 't0',
      phase: 'open',
      outcome: 'pending',
      peer: null,
    } as const,
    line: 'move        ticket t0, phase open, outcome pending, to an unknown host',
  },
  {
    name: 'a receiving imp',
    move: { kind: 'receiving', ticketId: 't2', peer: 'host:a' } as const,
    line: 'move        receiving from host:a (ticket t2)',
  },
  {
    name: 'a receiving imp whose sender is no longer on record',
    move: { kind: 'receiving', ticketId: 't3', peer: null } as const,
    line: 'move        receiving from an unknown host (ticket t3)',
  },
])('#formatExplain shows the move of $name beside its state', (row) => {
  const explanation: Explanation = {
    name: 'web',
    state: 'stopped',
    lastBoot: { cause: 'cold' },
    move: row.move,
  };

  expect(formatExplain(explanation).split('\n')).toStrictEqual([
    'name        web',
    'state       stopped',
    row.line,
    'last boot   cold boot',
  ]);
});
