import { expect, test } from 'bun:test';
import { buildMockOperationStep } from '@impz/durable/test-utils/build-mock-operation-step';
import { pickIndexProbe } from './pick-index-probe';

test.each([
  {
    name: 'an index step that succeeded',
    step: { state: 'succeeded' as const, hasUndoRecord: true, undoRecord: { digest: 'sha256:aa' } },
    expected: { kind: 'written' },
  },
  {
    name: 'an index step that never started',
    step: { state: 'queued' as const },
    expected: { kind: 'absent' },
  },
  {
    name: 'an index step that failed before it tried the put',
    step: { state: 'failed' as const },
    expected: { kind: 'absent' },
  },
  {
    name: 'an index step that failed after it tried the put',
    step: { state: 'failed' as const, hasUndoRecord: true, undoRecord: { digest: 'sha256:aa' } },
    expected: { kind: 'read', digest: 'sha256:aa' },
  },
  {
    name: 'an index step that a restart cut after it tried the put',
    step: { state: 'running' as const, hasUndoRecord: true, undoRecord: { digest: 'sha256:aa' } },
    expected: { kind: 'read', digest: 'sha256:aa' },
  },
])('it answers $expected.kind for $name', (row) => {
  const steps = [
    buildMockOperationStep({ position: 0, name: 'hold', state: 'succeeded' }),
    buildMockOperationStep({ position: 1, name: 'index', ...row.step }),
  ];

  expect(pickIndexProbe(steps)).toStrictEqual(row.expected);
});
