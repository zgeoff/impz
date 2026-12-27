import { expect, test } from 'bun:test';
import { MalformedResponseError, ORPCError, ResponseError } from '@orpc/client';
import { readErrorStatus } from './read-error-status';

test('it reads the status of the response an oRPC error was decoded from', () => {
  const response = { status: 409, headers: {}, body: undefined };

  const error = new ORPCError('INVALID_STATE', { cause: new ResponseError({ response }) });

  expect(readErrorStatus(error)).toBe(409);
});

test('it reads the status of an answer that was no oRPC answer', () => {
  const response = { status: 502, headers: {}, body: 'bad gateway' };

  expect(readErrorStatus(new MalformedResponseError({ response }))).toBe(502);
});

test('it reads the status of the response over the one of the code', () => {
  const response = { status: 503, headers: {}, body: undefined };

  const error = new ORPCError('NOT_FOUND', { cause: new ResponseError({ response }) });

  expect(readErrorStatus(error)).toBe(503);
});

test.each([
  ['NOT_FOUND', 404],
  ['UNAUTHORIZED', 401],
  ['INVALID_STATE', 409],
  ['DISK_FULL', 507],
])('it reads an oRPC error %s that no response caused as %d', (code, status) => {
  expect(readErrorStatus(new ORPCError(code))).toBe(status);
});

test.each([
  ['an oRPC error whose code has no status', new ORPCError('UNEXPECTED_ANSWER')],
  ['an error whose cause is no response', new Error('lost', { cause: new Error('reset') })],
  ['a value that is no error', 'lost'],
])('it returns undefined for %s', (_title, error) => {
  expect(readErrorStatus(error)).toBeUndefined();
});
