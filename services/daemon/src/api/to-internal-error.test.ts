import { expect, test } from 'bun:test';
import { ORPCError } from '@orpc/server';
import { toInternalError } from './to-internal-error';

test('it passes an oRPC error as it is', () => {
  const error = new ORPCError('CONFLICT', { message: 'dev is taken' });

  expect(toInternalError(error)).toBe(error);
});

test('it hides the code and the message of an error that carries its own code', () => {
  const error = Object.assign(new Error('ENOENT: no such file, open /var/lib/impd/key'), {
    code: 'ENOENT',
  });

  const internal = toInternalError(error);

  expect(internal).toBeInstanceOf(ORPCError);

  expect(internal).toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Internal server error',
    data: undefined,
    cause: error,
  });
});

test('it turns a thrown value that is no error into an internal error', () => {
  expect(toInternalError('boom')).toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Internal server error',
    cause: 'boom',
  });
});
