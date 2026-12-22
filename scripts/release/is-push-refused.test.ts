import { expect, test } from 'bun:test';
import { isPushRefused } from './is-push-refused';

test.each([
  ['unauthorized: unauthenticated: User cannot be authenticated with the token provided.\n'],
  ['denied: denied\n'],
  ['denied: permission_denied: write_package\n'],
  ['tag does not exist: ghcr.io/example/imp:1\n'],
  ['An image does not exist locally with the tag: ghcr.io/example/imp\n'],
])('it reads %j as a push that a retry cannot fix', (stderr) => {
  expect(isPushRefused(stderr)).toBeTrue();
});

test.each([
  ['unknown blob\n'],
  ['unauthorized: authentication required\n'],
  ['received unexpected HTTP status: 502 Bad Gateway\n'],
  ['Get "https://ghcr.io/v2/": net/http: TLS handshake timeout\n'],
  ['unexpected EOF\n'],
  [''],
])('it reads %j as a push worth another try', (stderr) => {
  expect(isPushRefused(stderr)).toBeFalse();
});
