import { expect, test } from 'bun:test';
import { buildMockOperation } from '@impz/durable/test-utils/build-mock-operation';
import { buildMockOperationStep } from '@impz/durable/test-utils/build-mock-operation-step';
import { ARTIFACT_FETCH_KIND, ARTIFACT_PUBLISH_KIND } from './constants';
import { pickHolderConflict } from './pick-holder-conflict';

test.each([
  { name: 'a running publish that holds the holder', other: {}, expected: 'op-2' },
  { name: 'a publish under another holder', other: { holder: 'set:move/t2' }, expected: 'none' },
  { name: 'a publish that succeeded', other: { state: 'succeeded' as const }, expected: 'none' },
  { name: 'a publish that failed', other: { state: 'failed' as const }, expected: 'none' },
  {
    name: 'a publish whose hold has not ended',
    other: { holdState: 'running' as const },
    expected: 'none',
  },
  { name: 'a publish whose hold was undone', other: { holdUndoneAt: 5 }, expected: 'none' },
  { name: 'a fetch under the holder', other: { kind: ARTIFACT_FETCH_KIND }, expected: 'none' },
  { name: 'the publish itself', other: { id: 'op-1' }, expected: 'none' },
])('it answers $expected for $name', (row) => {
  const other = buildMockOperation({
    id: row.other.id ?? 'op-2',
    kind: row.other.kind ?? ARTIFACT_PUBLISH_KIND,
    state: row.other.state ?? 'running',
    params: { holder: row.other.holder ?? 'set:move/t1' },
    steps: [
      buildMockOperationStep({
        position: 0,
        name: 'hold',
        state: row.other.holdState ?? 'succeeded',
        undoneAt: row.other.holdUndoneAt ?? null,
      }),
    ],
  });

  const conflict = pickHolderConflict([other], { operationId: 'op-1', holder: 'set:move/t1' });

  expect(conflict?.id ?? 'none').toBe(row.expected);
});
