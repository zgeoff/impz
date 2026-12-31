import { expect, test } from 'bun:test';
import { ArtifactSetError } from '../../features/moves/sets/artifact-set-error';
import { isPeerOutage } from './is-peer-outage';

test.each([
  ['a reset connection', 'ECONNRESET'],
  ['a refused connection', 'ECONNREFUSED'],
  ['a broken pipe', 'EPIPE'],
  ['a socket timeout', 'ETIMEDOUT'],
])('#isPeerOutage counts %s as an outage', (_label, code) => {
  const error = Object.assign(new TypeError(`${code}: the socket failed`), { code });

  expect(isPeerOutage(error)).toBeTrue();
});

test('#isPeerOutage counts a reset connection behind a wrapping error as an outage', () => {
  const reset = Object.assign(new TypeError('ECONNRESET: closed'), { code: 'ECONNRESET' });

  expect(isPeerOutage(new Error('the read failed', { cause: reset }))).toBeTrue();
});

test('#isPeerOutage counts an error that is its own cause as no outage', () => {
  const error = new Error('failed');

  error.cause = error;

  expect(isPeerOutage(error)).toBeFalse();
});

test.each([
  ['a missing blob', () => new ArtifactSetError('BLOB_MISSING', 'the peer has no blob')],
  ['a corrupt blob', () => new ArtifactSetError('BLOB_CORRUPT', 'the digest differs')],
  ['an unsigned answer', () => new Error('the answer carries no signature')],
  ['an abort', () => new DOMException('aborted', 'AbortError')],
  ['an unknown socket code', () => Object.assign(new Error('EACCES'), { code: 'EACCES' })],
  ['a value that is not an error', () => 'ECONNRESET'],
])('#isPeerOutage counts %s as no outage', (_label, buildError) => {
  expect(isPeerOutage(buildError())).toBeFalse();
});
