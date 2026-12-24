import { expect, test } from 'bun:test';
import { RefusedError } from './refused-error';

test('it carries the code a script branches on, its message and its cause', () => {
  const cause = new Error('the disk is gone');
  const error = new RefusedError('NOT_FOUND', 'no imp dev', { cause });

  expect({
    name: error.name,
    code: error.code,
    message: error.message,
    cause: error.cause,
  }).toStrictEqual({ name: 'RefusedError', code: 'NOT_FOUND', message: 'no imp dev', cause });
});
