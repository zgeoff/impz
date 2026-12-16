import { expect, test } from 'bun:test';
import { ORPCError } from '@orpc/server';
import { ImpdError } from '../platform/errors/impd-error';
import { toORPCError } from './to-orpc-error';

test('it sends a domain error with its code, message and data', () => {
  const error = toORPCError(
    new ImpdError('MOVING', {
      message: 'dev is moving between hosts',
      data: { retryAfterS: 30 },
    }),
  );

  expect(error).toBeInstanceOf(ORPCError);

  expect(error).toMatchObject({
    code: 'MOVING',
    message: 'dev is moving between hosts',
    data: { retryAfterS: 30 },
  });
});

test('it passes a domain error whose code has no HTTP status as it is', () => {
  const error = new ImpdError('TUNNEL_LIMIT', { message: 'dev has 4 tunnels open already' });

  expect(toORPCError(error)).toBe(error);
});

test('it keeps the cause of a domain error', () => {
  const cause = new Error('ENOSPC');

  expect(
    toORPCError(new ImpdError('INTERNAL_SERVER_ERROR', { message: 'write failed', cause })),
  ).toMatchObject({ cause });
});

test('it passes any other error as it is', () => {
  const error = new Error('boom');

  expect(toORPCError(error)).toBe(error);
});
