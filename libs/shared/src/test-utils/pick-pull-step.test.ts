import { expect, test } from 'bun:test';
import { pickPullStep } from './pick-pull-step';

test('it is done when the pull passed', () => {
  expect(
    pickPullStep({ exitCode: 0, stderr: '' }, 1, { attempts: 4, firstDelayMs: 5000 }),
  ).toStrictEqual({ kind: 'done' });
});

test.each([
  'Error response from daemon: manifest unknown',
  'toomanyrequests: rate limit exceeded',
  'Error response from daemon: received unexpected HTTP status: 503',
  'status code 429',
  'unexpected status from HEAD request to https://ghcr.io/v2/a/b/manifests/1: 429',
  'unexpected HTTP status: 520',
  'net/http: TLS handshake timeout',
  'read tcp 10.0.0.2:41234->140.82.112.33:443: read: connection reset by peer',
])('it waits and pulls again after %p', (stderr) => {
  expect(
    pickPullStep({ exitCode: 1, stderr: `${stderr}\n` }, 1, { attempts: 4, firstDelayMs: 5000 }),
  ).toStrictEqual({ kind: 'wait', delayMs: 5000, reason: stderr });
});

test.each([
  'Error response from daemon: pull access denied',
  'invalid reference format',
  'failed to resolve reference "ghcr.io/a/b:500": pull access denied',
  'Error response from daemon: manifest for ghcr.io/a/b:529 not found',
])('it fails at once after %p', (stderr) => {
  expect(
    pickPullStep({ exitCode: 1, stderr }, 1, { attempts: 4, firstDelayMs: 5000 }),
  ).toStrictEqual({ kind: 'fail', reason: stderr });
});

test.each([
  [2, 10_000],
  [3, 20_000],
])('it doubles the wait before attempt %p to %p ms', (attempt, delayMs) => {
  expect(
    pickPullStep({ exitCode: 1, stderr: 'manifest unknown' }, attempt, {
      attempts: 4,
      firstDelayMs: 5000,
    }),
  ).toStrictEqual({ kind: 'wait', delayMs, reason: 'manifest unknown' });
});

test('it fails with the registry message after its last attempt', () => {
  expect(
    pickPullStep({ exitCode: 1, stderr: 'manifest unknown' }, 4, {
      attempts: 4,
      firstDelayMs: 5000,
    }),
  ).toStrictEqual({ kind: 'fail', reason: 'still failed after 4 attempts: manifest unknown' });
});
