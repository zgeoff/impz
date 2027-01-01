import { expect, test } from 'bun:test';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { buildExplanation } from './build-explanation';

test('#buildExplanation puts what impd explains beside the imp', () => {
  const imp = buildMockImp({ name: 'web', state: 'running', coldBootReason: 'kernel changed' });

  const explanation = buildExplanation(imp, {
    awake: { because: 'cpu', message: 'Its CPU is busy.' },
    claimed: null,
    parked: null,
    lastColdBoots: [{ bootId: 'boot-1', cause: 'start', at: '2026-01-02T03:04:05.000Z' }],
    nextBootIsCold: [],
  });

  expect(explanation).toStrictEqual({
    name: 'web',
    state: 'running',
    coldBootReason: 'kernel changed',
    awake: { because: 'cpu', message: 'Its CPU is busy.' },
    claimed: null,
    parked: null,
    lastColdBoots: [{ bootId: 'boot-1', cause: 'start', at: '2026-01-02T03:04:05.000Z' }],
    nextBootIsCold: [],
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
  const imp = buildMockImp({ name: 'web', state: 'stopped' });

  const explanation = buildExplanation(
    imp,
    { awake: null, claimed: null, parked: null, lastColdBoots: [], nextBootIsCold: [] },
    row.checkpoints,
  );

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

  const explanation = buildExplanation(
    imp,
    { awake: null, claimed: null, parked: null, lastColdBoots: [], nextBootIsCold: [] },
    [],
    {
      ticket: 't1',
      peer: 'b',
      imp: { id: imp.id, name: imp.name, project: null },
      left: [],
      changedAtMs: 0,
      ...row.ticket,
    },
  );

  expect(explanation.move).toStrictEqual(row.expected);
});
