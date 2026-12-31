import { expect, test } from 'bun:test';
import { readEndSignal } from './read-end-signal';
import { createRevocations } from './revocations';

test('it aborts once any credential behind the principal is removed', () => {
  const revocations = createRevocations();
  const ended = readEndSignal(revocations, { revokedBy: ['grant-1', 'token-1'] });
  const before = ended?.aborted;

  revocations.revoke('token-1');

  expect([before, ended?.aborted]).toStrictEqual([false, true]);
});

test('it gives null for a principal that nothing can end', () => {
  expect(readEndSignal(createRevocations(), { revokedBy: [] })).toBeNull();
});
