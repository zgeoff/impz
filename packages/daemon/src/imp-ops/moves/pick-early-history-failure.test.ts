import { expect, test } from 'bun:test';
import { ImpdError } from '../../platform/errors/impd-error';
import { DiskFullError } from '../../vm/storage/disk-full-error';
import { pickEarlyHistoryFailure } from './pick-early-history-failure';

test('it refuses the move for a history with no room', () => {
  const error = new DiskFullError(1024, 0, 2048);

  expect(pickEarlyHistoryFailure(error)).toStrictEqual({ kind: 'refused', error });
});

test.each([
  { failure: 'a missing snapshot', error: new Error("cannot open 'tank/a@cp-one'") },
  { failure: 'another refusal', error: new ImpdError('CONFLICT', { message: 'busy' }) },
  { failure: 'a value that is no error', error: 'gone' },
])('it leaves the history to the seal after $failure', (row) => {
  expect(pickEarlyHistoryFailure(row.error)).toStrictEqual({ kind: 'discarded' });
});
