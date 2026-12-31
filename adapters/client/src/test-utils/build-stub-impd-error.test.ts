import { expect, test } from 'bun:test';
import { isDefinedError } from '@orpc/client';
import { readErrorStatus } from '../connection/read-error-status';
import { buildStubImpdError } from './build-stub-impd-error';

test('it builds a defined error with the status impd answers for a declared code', () => {
  const error = buildStubImpdError('MOVING', {
    message: 'move in progress',
    data: { retryAfterS: 5 },
  });

  expect({
    isDefined: isDefinedError(error),
    code: error.code,
    message: error.message,
    data: error.data,
    status: readErrorStatus(error),
  }).toStrictEqual({
    isDefined: true,
    code: 'MOVING',
    message: 'move in progress',
    data: { retryAfterS: 5 },
    status: 409,
  });
});

test('it builds an undefined error for a code the contract does not declare', () => {
  const error = buildStubImpdError('GATEWAY_TIMEOUT');

  expect({ isDefined: isDefinedError(error), status: readErrorStatus(error) }).toStrictEqual({
    isDefined: false,
    status: 504,
  });
});

test('it takes the status the test gives over the one of the code', () => {
  expect(readErrorStatus(buildStubImpdError('UNAUTHORIZED', { status: 403 }))).toBe(403);
});
