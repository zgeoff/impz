import { expect, test } from 'bun:test';
import { ImpdError } from '../../platform/errors/impd-error';
import { DiskFullError } from '../../vm/storage/disk-full-error';
import { pickEarlyHistoryFailure } from './pick-early-history-failure';

test.each([
  { failure: 'the disk budget', error: new DiskFullError(1024, 0, 2048) },
  { failure: 'a full filesystem', error: Object.assign(new Error('write'), { code: 'ENOSPC' }) },
  { failure: 'a quota', error: Object.assign(new Error('write'), { code: 'EDQUOT' }) },
  {
    failure: 'a full filesystem that a subprocess reports',
    error: new Error('cp: error writing delta-0: No space left on device'),
  },
  {
    failure: 'a full pool',
    error: new Error("cannot create 'tank/a/staging/new-op': out of space"),
  },
  {
    failure: 'a full filesystem under another error',
    error: new Error('the history failed', { cause: new Error('No space left on device') }),
  },
])('it refuses the move for $failure', (row) => {
  expect(pickEarlyHistoryFailure(row.error)).toStrictEqual({ kind: 'refused', error: row.error });
});

test.each([
  { failure: 'a missing snapshot', error: new Error("cannot open 'tank/a@cp-one'") },
  { failure: 'a missing file', error: Object.assign(new Error('open'), { code: 'ENOENT' }) },
  { failure: 'another refusal', error: new ImpdError('CONFLICT', { message: 'busy' }) },
  { failure: 'a value that is no error', error: 'gone' },
])('it leaves the history to the seal after $failure', (row) => {
  expect(pickEarlyHistoryFailure(row.error)).toStrictEqual({ kind: 'discarded' });
});
