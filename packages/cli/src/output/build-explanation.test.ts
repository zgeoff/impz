import { expect, test } from 'bun:test';
import type { Fallback } from '@impz/api';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { buildExplanation } from './build-explanation';

test('#buildExplanation keeps the last boot’s fallback as the API sends it', () => {
  const fallback: Fallback = {
    reason: { code: 'none' },
    atMs: 1_767_323_045_000,
    isMemoryKept: false,
  };

  const imp = buildMockImp({ name: 'web', state: 'running' });

  expect(buildExplanation(imp, { cause: 'cold', reason: 'x', fallback })).toStrictEqual({
    name: 'web',
    state: 'running',
    lastBoot: { cause: 'cold', reason: 'x' },
    fallback,
  });
});

test('#buildExplanation adds why a sleeping imp’s next wake is cold, beside its last boot', () => {
  const imp = buildMockImp({
    name: 'web',
    state: 'sleeping',
    coldBootReason: 'kernel changed',
  });

  expect(buildExplanation(imp, { cause: 'restored' })).toStrictEqual({
    name: 'web',
    state: 'sleeping',
    lastBoot: { cause: 'restored' },
    nextBootReason: 'kernel changed',
  });
});

test('#buildExplanation leaves out a running imp’s cold boot reason as a next boot', () => {
  const imp = buildMockImp({
    name: 'web',
    state: 'running',
    coldBootReason: 'kernel changed',
  });

  expect(buildExplanation(imp, { cause: 'unknown' })).toStrictEqual({
    name: 'web',
    state: 'running',
    lastBoot: { cause: 'unknown' },
  });
});

test.each([
  {
    name: 'no checkpoints',
    checkpoints: [],
    expected: undefined,
  },
  {
    name: 'a pinned and an unpinned checkpoint',
    checkpoints: [
      { id: 'cp-b', createdAt: new Date(0), diskMib: 1, pinned: false, digest: null },
      {
        id: 'cp-a',
        label: 'clean',
        createdAt: new Date(0),
        diskMib: 1,
        pinned: true,
        digest: 'sha256:abc',
      },
    ],
    expected: [
      { id: 'cp-b', isPinned: false, digest: null },
      { id: 'cp-a', label: 'clean', isPinned: true, digest: 'sha256:abc' },
    ],
  },
])('#buildExplanation lists $name', (row) => {
  const imp = buildMockImp({ name: 'web', state: 'running' });
  const explanation = buildExplanation(imp, { cause: 'restored' }, row.checkpoints);

  expect(explanation.checkpoints).toStrictEqual(row.expected);
});

test.each([
  {
    name: 'a sending imp with no outcome on record as pending',
    state: 'sending' as const,
    status: {
      set: { ticketId: 't1', phase: 'open' as const, outcome: null, peer: 'host:b' },
    },
    expected: {
      kind: 'sending',
      ticketId: 't1',
      phase: 'open',
      outcome: 'pending',
      peer: 'host:b',
    },
  },
  {
    name: 'a moved imp with the outcome the sender recorded',
    state: 'moved' as const,
    status: {
      set: {
        ticketId: 't2',
        phase: 'accepted' as const,
        outcome: 'moved' as const,
        peer: 'host:b',
      },
    },
    expected: {
      kind: 'sending',
      ticketId: 't2',
      phase: 'accepted',
      outcome: 'moved',
      peer: 'host:b',
    },
  },
  {
    name: 'a sending imp whose older sender names no receiver',
    state: 'sending' as const,
    status: { set: { ticketId: 't0', phase: 'open' as const, outcome: null } },
    expected: {
      kind: 'sending',
      ticketId: 't0',
      phase: 'open',
      outcome: 'pending',
      peer: null,
    },
  },
  {
    name: 'a receiving imp with its ticket and the sender',
    state: 'receiving' as const,
    status: { receive: { ticketId: 't3', peer: 'host:a' } },
    expected: { kind: 'receiving', ticketId: 't3', peer: 'host:a' },
  },
  {
    name: 'a receiving imp whose sender is no longer on record',
    state: 'receiving' as const,
    status: { receive: { ticketId: 't4', peer: null } },
    expected: { kind: 'receiving', ticketId: 't4', peer: null },
  },
  {
    name: 'an imp whose last move aborted and cleared its mark, as aborted',
    state: undefined,
    status: {
      set: { ticketId: 't5', phase: 'open' as const, outcome: 'aborted' as const, peer: 'host:b' },
    },
    expected: {
      kind: 'sending',
      ticketId: 't5',
      phase: 'open',
      outcome: 'aborted',
      peer: 'host:b',
    },
  },
  {
    name: 'an imp that came back after a finished move, as none',
    state: undefined,
    status: {
      set: {
        ticketId: 't6',
        phase: 'accepted' as const,
        outcome: 'moved' as const,
        peer: 'host:b',
      },
    },
    expected: undefined,
  },
])('#buildExplanation shows the move of $name', (row) => {
  const imp = buildMockImp({
    name: 'web',
    state: 'stopped',
    ...(row.state !== undefined && { move: row.state }),
  });

  const explanation = buildExplanation(imp, { cause: 'unknown' }, [], {
    state: row.state ?? null,
    peer: null,
    sentBytes: 0,
    totalBytes: 0,
    isDone: false,
    error: null,
    ...row.status,
  });

  expect(explanation.move).toStrictEqual(row.expected);
});
