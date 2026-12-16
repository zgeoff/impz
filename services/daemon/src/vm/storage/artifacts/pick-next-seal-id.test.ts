import { expect, test } from 'bun:test';
import { pickNextSealId } from './pick-next-seal-id';
import type { SealCandidate } from './pick-next-seal-id';

test.each<[string, SealCandidate[], string | undefined]>([
  ['no rows', [], undefined],
  [
    'the first due row',
    [
      { id: 'a', parent_id: null, state: 'ready', seal_deferred: 0, seal_retry_at: null },
      { id: 'b', parent_id: null, state: 'ready', seal_deferred: 0, seal_retry_at: null },
    ],
    'a',
  ],
  [
    'a row that nobody asked for is skipped',
    [
      { id: 'a', parent_id: null, state: 'ready', seal_deferred: 1, seal_retry_at: null },
      { id: 'b', parent_id: null, state: 'ready', seal_deferred: 0, seal_retry_at: null },
    ],
    'b',
  ],
  [
    'a row in its backoff is skipped',
    [
      { id: 'a', parent_id: null, state: 'ready', seal_deferred: 0, seal_retry_at: 2000 },
      { id: 'b', parent_id: null, state: 'ready', seal_deferred: 0, seal_retry_at: null },
    ],
    'b',
  ],
  [
    'a row out of its backoff is due',
    [{ id: 'a', parent_id: null, state: 'ready', seal_deferred: 0, seal_retry_at: 1000 }],
    'a',
  ],
  [
    'a row that is removing is skipped',
    [{ id: 'a', parent_id: null, state: 'removing', seal_deferred: 0, seal_retry_at: null }],
    undefined,
  ],
  [
    'a child waits for a parent that nobody asked for',
    [
      { id: 'a', parent_id: null, state: 'ready', seal_deferred: 1, seal_retry_at: null },
      { id: 'b', parent_id: 'a', state: 'ready', seal_deferred: 0, seal_retry_at: null },
    ],
    undefined,
  ],
  [
    'a child waits for a parent in its backoff',
    [
      { id: 'a', parent_id: null, state: 'ready', seal_deferred: 0, seal_retry_at: 2000 },
      { id: 'b', parent_id: 'a', state: 'ready', seal_deferred: 0, seal_retry_at: null },
    ],
    undefined,
  ],
  [
    'a grandchild waits for a grandparent that nobody asked for',
    [
      { id: 'a', parent_id: null, state: 'ready', seal_deferred: 1, seal_retry_at: null },
      { id: 'b', parent_id: 'a', state: 'ready', seal_deferred: 0, seal_retry_at: null },
      { id: 'c', parent_id: 'b', state: 'ready', seal_deferred: 0, seal_retry_at: null },
    ],
    undefined,
  ],
  [
    'a grandchild waits for a grandparent in its backoff',
    [
      { id: 'a', parent_id: null, state: 'ready', seal_deferred: 0, seal_retry_at: 2000 },
      { id: 'b', parent_id: 'a', state: 'ready', seal_deferred: 0, seal_retry_at: null },
      { id: 'c', parent_id: 'b', state: 'ready', seal_deferred: 0, seal_retry_at: null },
    ],
    undefined,
  ],
  [
    'a child of a sealed parent, which is not among the rows',
    [{ id: 'b', parent_id: 'a', state: 'ready', seal_deferred: 0, seal_retry_at: null }],
    'b',
  ],
  [
    'a due parent before its child',
    [
      { id: 'a', parent_id: null, state: 'ready', seal_deferred: 0, seal_retry_at: null },
      { id: 'b', parent_id: 'a', state: 'ready', seal_deferred: 0, seal_retry_at: null },
    ],
    'a',
  ],
])('#pickNextSealId picks %s', (_name, rows, expected) => {
  expect(pickNextSealId(rows, 1000)).toBe(expected);
});
