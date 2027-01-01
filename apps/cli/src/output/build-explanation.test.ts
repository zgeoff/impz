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
    name: 'an imp on its way out',
    ticket: { side: 'source' as const, phase: 'offered' as const, isOpen: true, why: null },
    expected: { kind: 'sending', ticketId: 't1', phase: 'offered', peer: 'b' },
  },
  {
    name: 'an imp that the other host refused, with the reason',
    ticket: {
      side: 'source' as const,
      phase: 'aborted' as const,
      isOpen: false,
      why: { code: 'DISK_FULL', message: 'no room' },
    },
    expected: { kind: 'sending', ticketId: 't1', phase: 'aborted', peer: 'b', why: 'no room' },
  },
  {
    name: 'an imp that came here, as none',
    ticket: { side: 'target' as const, phase: 'done' as const, isOpen: false, why: null },
    expected: undefined,
  },
])('#buildExplanation shows the move of $name', (row) => {
  const imp = buildMockImp({ name: 'web', state: 'stopped' });

  const explanation = buildExplanation(imp, { cause: 'unknown' }, [], {
    ticket: 't1',
    peer: 'b',
    imp: { id: imp.id, name: imp.name, project: null },
    left: [],
    changedAtMs: 0,
    ...row.ticket,
  });

  expect(explanation.move).toStrictEqual(row.expected);
});
