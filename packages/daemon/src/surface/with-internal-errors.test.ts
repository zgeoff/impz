import { expect, mock, test } from 'bun:test';
import { ORPCError } from '@orpc/server';
import { withInternalErrors } from './with-internal-errors';

test('it returns what the run returns', async () => {
  const logFailure = mock<(failure: unknown) => void>();

  const result = await withInternalErrors(() => Promise.resolve('done'), logFailure);

  expect(result).toBe('done');
  expect(logFailure).not.toHaveBeenCalled();
});

test('it rethrows an oRPC error as it is, without logging it', async () => {
  const logFailure = mock<(failure: unknown) => void>();

  const error = new ORPCError('CONFLICT', { message: 'dev is taken' });

  const failure = await withInternalErrors(() => {
    throw error;
  }, logFailure).catch((error_: unknown) => error_);

  expect(failure).toBe(error);
  expect(logFailure).not.toHaveBeenCalled();
});

test('it logs any other error and throws an internal error in its place', async () => {
  const logFailure = mock<(failure: unknown) => void>();
  const error = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });

  const failure = await withInternalErrors(() => {
    throw error;
  }, logFailure).catch((error_: unknown) => error_);

  expect(failure).toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Internal server error',
    cause: error,
  });

  expect(logFailure).toHaveBeenCalledExactlyOnceWith(error);
});
