import { expect, test } from 'bun:test';
import { MalformedResponseError, ORPCError } from '@orpc/client';
import { readErrorStatus } from './read-error-status';
import { toStatusNamedError } from './to-status-named-error';

test('it names a refusal that is no oRPC answer by its HTTP status', () => {
  const response = { status: 401, headers: {}, body: { error: 'unauthorized' } };

  const refusal = new MalformedResponseError({ response });

  const error = toStatusNamedError(refusal);

  expect(error).toBeInstanceOf(ORPCError);
  expect(error).toMatchObject({ code: 'UNAUTHORIZED', message: 'Unauthorized', cause: refusal });
  expect(readErrorStatus(error)).toBe(401);
});

test('it names a refusal whose status oRPC has no code for as malformed', () => {
  const response = { status: 418, headers: {}, body: 'teapot' };

  expect(toStatusNamedError(new MalformedResponseError({ response }))).toMatchObject({
    code: 'MALFORMED_ORPC_ERROR_RESPONSE',
  });
});

test('it passes through a successful answer that was no oRPC answer', () => {
  const response = { status: 200, headers: {}, body: '<html>' };

  const failure = new MalformedResponseError({ response });

  expect(toStatusNamedError(failure)).toBe(failure);
});

test('it passes through an error that is no malformed answer', () => {
  const failure = new TypeError('fetch failed');

  expect(toStatusNamedError(failure)).toBe(failure);
});
