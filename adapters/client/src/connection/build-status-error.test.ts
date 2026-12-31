import { expect, test } from 'bun:test';
import { ORPCError } from '@orpc/client';
import { buildStatusError } from './build-status-error';
import { readErrorStatus } from './read-error-status';

test('it builds an oRPC error whose status reads as the one given', () => {
  const error = buildStatusError('UNEXPECTED_ANSWER', { status: 503, message: 'down' });

  expect(error).toBeInstanceOf(ORPCError);
  expect(error).toMatchObject({ code: 'UNEXPECTED_ANSWER', message: 'down' });
  expect(readErrorStatus(error)).toBe(503);
});

test('it keeps the data of the refusal', () => {
  const error = buildStatusError('TOO_MANY_REQUESTS', {
    status: 429,
    message: 'try again later',
    data: { retryAfterS: 60 },
  });

  expect(error.data).toStrictEqual({ retryAfterS: 60 });
});
