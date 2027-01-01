import { expect, test } from 'bun:test';
import { buildMockOperation } from '@impz/api/test-utils/build-mock-operation';
import {
  ExecError,
  MissingFeatureError,
  ORPCError,
  OperationError,
  UnknownProcedureError,
} from '@impz/client';
import { buildFailure } from './build-failure';
import type { Failure } from './build-failure';
import { RefusedError } from './refused-error';
import { UnavailableError } from './unavailable-error';
import { UsageError } from './usage-error';

test.each<[string, unknown, Failure]>([
  ['a usage error', new UsageError('no name'), { kind: 'usage', message: 'no name' }],
  [
    'a refusal of the CLI',
    new RefusedError('NOT_FOUND', 'no log'),
    { kind: 'refused', code: 'NOT_FOUND', message: 'no log' },
  ],
  [
    'a failed operation',
    new OperationError(
      buildMockOperation({
        state: 'failed',
        error: { code: 'CREATE_FAILED', message: 'the pool is full' },
      }),
    ),
    { kind: 'refused', code: 'CREATE_FAILED', message: 'the pool is full' },
  ],
  [
    'an operation that failed on what the user typed',
    new OperationError(
      buildMockOperation({
        state: 'failed',
        error: { code: 'BAD_REQUEST', message: 'the image name is taken by impd' },
      }),
    ),
    { kind: 'usage', message: 'the image name is taken by impd' },
  ],
  [
    'a feature impd lacks',
    new MissingFeatureError('sessionOffsets', 'has no session offsets', 'repeat output'),
    {
      kind: 'refused',
      code: 'MISSING_FEATURE',
      message:
        'this impd has no session offsets and would repeat output; nothing was changed. Upgrade impd, or use an older imp CLI',
    },
  ],
  [
    'a procedure impd lacks',
    new UnknownProcedureError('imps.get'),
    { kind: 'refused', code: 'MISSING_FEATURE', message: 'impd has no procedure imps.get' },
  ],
  [
    'input impd cannot read',
    new ORPCError('BAD_REQUEST', { message: 'Input validation failed' }),
    { kind: 'usage', message: 'Input validation failed' },
  ],
  [
    'a step of a Dockerfile that failed',
    Object.assign(
      new ORPCError('BUILD_FAILED', {
        message: 'docker build failed at [2/2] RUN make all, with exit code 2:\nno rule for all',
        data: { step: '[2/2] RUN make all', exitCode: 2, lines: ['no rule for all'] },
      }),
      { defined: true },
    ),
    {
      kind: 'usage',
      message: 'docker build failed at [2/2] RUN make all, with exit code 2:\nno rule for all',
    },
  ],
  [
    'a declared refusal of impd',
    new ORPCError('INVALID_STATE', { message: 'dev is stopped' }),
    { kind: 'refused', code: 'INVALID_STATE', message: 'dev is stopped' },
  ],
  [
    'a declared refusal with data',
    Object.assign(new ORPCError('MOVING', { message: 'dev is moving', data: { retryAfterS: 5 } }), {
      defined: true,
    }),
    { kind: 'refused', code: 'MOVING', message: 'dev is moving', data: { retryAfterS: 5 } },
  ],
  [
    'an undeclared refusal, without its data',
    new ORPCError('FORBIDDEN', { message: 'denied', data: { trace: 'x' } }),
    { kind: 'refused', code: 'FORBIDDEN', message: 'denied' },
  ],
  [
    'a declared refusal of an impd that is stopping',
    Object.assign(new ORPCError('SERVICE_UNAVAILABLE', { message: 'impd is stopping' }), {
      defined: true,
    }),
    { kind: 'unavailable', message: 'impd is stopping' },
  ],
  [
    'an operation that impd failed inside',
    new OperationError(
      buildMockOperation({
        state: 'failed',
        error: { code: 'INTERNAL_SERVER_ERROR', message: 'the boot broke' },
      }),
    ),
    { kind: 'bug', message: 'the boot broke' },
  ],
  [
    'a message of impd that the CLI cannot read',
    new ExecError('BAD_MESSAGE', 'impd sent a message the client does not know'),
    { kind: 'bug', message: 'impd sent a message the client does not know' },
  ],
  [
    'an undeclared error with a code for no answer',
    new ORPCError('SERVICE_UNAVAILABLE', { message: 'try later' }),
    { kind: 'unavailable', message: 'try later' },
  ],
  [
    'an undeclared error with a status for no answer',
    new ORPCError('MINT_FAILED', { message: 'no token' }),
    { kind: 'unavailable', message: 'no token' },
  ],
  [
    'an undeclared client error',
    new ORPCError('NOT_FOUND', { message: 'no imp dev' }),
    { kind: 'refused', code: 'NOT_FOUND', message: 'no imp dev' },
  ],
  [
    'an undeclared server error',
    new ORPCError('INTERNAL_SERVER_ERROR', { message: 'oh no' }),
    { kind: 'bug', message: 'INTERNAL_SERVER_ERROR: oh no' },
  ],
  [
    'a command cut off from its imp',
    new ExecError('CONNECTION_CLOSED', 'the connection closed'),
    { kind: 'unavailable', message: 'the connection closed' },
  ],
  [
    'a command impd would not run',
    new ExecError('NOT_FOUND', 'no imp dev'),
    { kind: 'refused', code: 'NOT_FOUND', message: 'no imp dev' },
  ],
  [
    'a host that gave no answer',
    new UnavailableError('home: timed out'),
    { kind: 'unavailable', message: 'home: timed out' },
  ],
  [
    'a connection code on the error',
    Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
    { kind: 'unavailable', message: 'refused' },
  ],
  [
    'a connection code on the cause',
    new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }),
    { kind: 'unavailable', message: 'fetch failed' },
  ],
  [
    'a timeout',
    new DOMException('timed out', 'TimeoutError'),
    { kind: 'unavailable', message: 'timed out' },
  ],
  [
    'a local file that cannot be read',
    Object.assign(new Error('no such file'), { code: 'ENOENT', syscall: 'open' }),
    { kind: 'refused', code: 'ENOENT', message: 'no such file' },
  ],
  ['any other error', new Error('boom'), { kind: 'bug', message: 'boom' }],
  ['a thrown value that is no error', 'boom', { kind: 'bug', message: 'boom' }],
])('it sorts %s', (_case, error, failure) => {
  expect(buildFailure(error)).toStrictEqual(failure);
});
