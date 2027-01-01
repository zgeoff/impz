import { expect, test } from 'bun:test';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { buildExplanation } from './build-explanation';
import type { Explanation } from './build-explanation';
import { formatExplain } from './format-explain';

test('#formatExplain says why an imp is awake, and why and when it booted cold', () => {
  const explanation: Explanation = {
    name: 'web',
    state: 'running',
    coldBootReason: 'wake failed: load failed',
    awake: { because: 'cpu', message: 'Its CPU is busy.' },
    claimed: null,
    parked: null,
    lastColdBoots: [
      { bootId: 'boot-2', cause: 'wake_fallback', at: '2026-01-03T03:04:05.000Z' },
      { bootId: 'boot-1', cause: 'start', at: '2026-01-02T03:04:05.000Z' },
    ],
    nextBootIsCold: [],
  };

  expect(formatExplain(explanation).split('\n')).toStrictEqual([
    'name        web',
    'state       running',
    'awake       Its CPU is busy.',
    'last boot   cold boot: wake failed: load failed',
    "cold boots  2026-01-03T03:04:05.000Z, a wake that couldn't use its memory",
    '            2026-01-02T03:04:05.000Z, a start',
  ]);
});

test('#formatExplain shows only the state of an imp with nothing to explain', () => {
  const explanation: Explanation = {
    name: 'web',
    state: 'sleeping',
    awake: null,
    claimed: null,
    parked: null,
    lastColdBoots: [],
    nextBootIsCold: [],
  };

  expect(formatExplain(explanation).split('\n')).toStrictEqual([
    'name        web',
    'state       sleeping',
  ]);
});

test('#formatExplain gives each reason why the next wake is cold a line', () => {
  const explanation: Explanation = {
    name: 'web',
    state: 'sleeping',
    awake: null,
    claimed: null,
    parked: null,
    lastColdBoots: [],
    nextBootIsCold: ['the CPU changed', 'its agent drive is gone'],
  };

  expect(formatExplain(explanation).split('\n')).toStrictEqual([
    'name        web',
    'state       sleeping',
    'next boot   cold boot: the CPU changed',
    '            cold boot: its agent drive is gone',
  ]);
});

test('#formatExplain says who holds an imp, and which work on it waits', () => {
  const explanation: Explanation = {
    name: 'web',
    state: 'stopped',
    awake: null,
    claimed: { code: 'MOVING', message: 'imp web is moving to b' },
    parked: { operationID: 'op-1', why: 'its disk is missing' },
    lastColdBoots: [],
    nextBootIsCold: [],
  };

  expect(formatExplain(explanation).split('\n')).toStrictEqual([
    'name        web',
    'state       stopped',
    'claimed     imp web is moving to b',
    'parked      its disk is missing (operation op-1)',
  ]);
});

test.each([
  ['a newline', 'first\nsecond', String.raw`first\x0asecond`],
  [
    'Unicode line separators',
    'first\u2028second\u2029third',
    String.raw`first\u2028second\u2029third`,
  ],
])('#formatExplain keeps a reason with %s on one line', (_name, reason, line) => {
  const explanation: Explanation = {
    name: 'web',
    state: 'running',
    coldBootReason: reason,
    awake: null,
    claimed: null,
    parked: null,
    lastColdBoots: [],
    nextBootIsCold: [],
  };

  expect(formatExplain(explanation).split(/\r\n|[\n\r\u2028\u2029\u0085]/u)).toStrictEqual([
    'name        web',
    'state       running',
    `last boot   cold boot: ${line}`,
  ]);
});

test.each([
  ['start', 'a start'],
  ['wake_fallback', "a wake that couldn't use its memory"],
  ['watchdog', 'the watchdog restarted it'],
  ['restore', 'a start from a checkpoint'],
  ['recovery', 'a start after it stopped by itself'],
  ['unknown', 'cause not recorded'],
] as const)('#formatExplain puts the cold boot cause %s in words', (cause, words) => {
  const explanation: Explanation = {
    name: 'web',
    state: 'running',
    awake: null,
    claimed: null,
    parked: null,
    lastColdBoots: [{ bootId: 'boot-1', cause, at: '2026-01-02T03:04:05.000Z' }],
    nextBootIsCold: [],
  };

  expect(formatExplain(explanation).split('\n').at(-1)).toBe(
    `cold boots  2026-01-02T03:04:05.000Z, ${words}`,
  );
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
])('#formatExplain lists $name last', (row) => {
  const explanation: Explanation = {
    name: 'web',
    state: 'stopped',
    awake: null,
    claimed: null,
    parked: null,
    lastColdBoots: [],
    nextBootIsCold: [],
    checkpoints: row.checkpoints,
  };

  expect(formatExplain(explanation).split('\n').slice(2)).toStrictEqual([...row.expected]);
});

test('#formatExplain shows the project, owner and labels of an imp', () => {
  const explanation = buildExplanation(
    buildMockImp({
      name: 'pr-142',
      project: 'shop',
      labels: { tier: 'web', env: 'dev' },
      owner: { iss: 'host:h1', sub: 'token:t1' },
    }),
    { awake: null, claimed: null, parked: null, lastColdBoots: [], nextBootIsCold: [] },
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
    name: 'a sending imp',
    move: { kind: 'sending', ticketId: 't1', phase: 'offered', peer: 'b' } as const,
    line: 'move        sending to b, offered (ticket t1)',
  },
  {
    name: 'an imp that the other host refused',
    move: {
      kind: 'sending',
      ticketId: 't0',
      phase: 'aborted',
      peer: 'host:b',
      why: 'no\nroom',
    } as const,
    line: String.raw`move        sending to host:b, aborted: no\x0aroom (ticket t0)`,
  },
  {
    name: 'a receiving imp',
    move: { kind: 'receiving', ticketId: 't2', phase: 'fetching', peer: 'a' } as const,
    line: 'move        receiving from a, fetching (ticket t2)',
  },
])('#formatExplain shows the move of $name', (row) => {
  const explanation: Explanation = {
    name: 'web',
    state: 'stopped',
    awake: null,
    claimed: null,
    parked: null,
    lastColdBoots: [],
    nextBootIsCold: [],
    move: row.move,
  };

  expect(formatExplain(explanation).split('\n')).toStrictEqual([
    'name        web',
    'state       stopped',
    row.line,
  ]);
});
