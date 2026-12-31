import { expect, test } from 'bun:test';
import { buildCredentialHash } from './build-credential-hash';
import { isCredential } from './is-credential';
import { buildMockExposure } from './test-utils/build-mock-exposure';

test.each([
  ['ann:a:password:with:colons', 'a password that holds colons, split at the first colon'],
  ['ann:', 'an empty password'],
])('it takes basic auth %s: %s', (credentials) => {
  const exposure = buildMockExposure({
    user: 'ann',
    hash: buildCredentialHash(credentials.slice('ann:'.length)),
  });

  const authorization = `Basic ${Buffer.from(credentials).toString('base64')}`;

  expect(isCredential(exposure, authorization)).toBeTrue();
});

test.each([
  ['basic', `basic ${Buffer.from('ann:secret').toString('base64')}`],
  ['token', 'bearer secret'],
] as const)('it takes the %s scheme in lowercase', (auth, authorization) => {
  const exposure = buildMockExposure({
    auth,
    user: auth === 'basic' ? 'ann' : null,
    hash: buildCredentialHash('secret'),
  });

  expect(isCredential(exposure, authorization)).toBeTrue();
});

test.each([
  [null, 'no header'],
  ['Basic', 'a scheme with no value'],
  ['Basic !!!', 'a value that is not base64 of a user and password'],
  [`Basic ${Buffer.from('no colon').toString('base64')}`, 'a value with no colon'],
  [`Basic ${Buffer.from('bob:secret').toString('base64')}`, 'another user'],
  [`Basic ${Buffer.from('ann:wrong').toString('base64')}`, 'a wrong password'],
  ['Bearer secret', 'a bearer token'],
])('it refuses basic auth given %s, %s', (authorization) => {
  const exposure = buildMockExposure({ user: 'ann', hash: buildCredentialHash('secret') });

  expect(isCredential(exposure, authorization)).toBeFalse();
});

test.each([
  [null, 'no header'],
  ['Bearer', 'a scheme with no value'],
  ['Bearer app-tokenx', 'another token'],
  [`Basic ${Buffer.from('app-token').toString('base64')}`, 'the token as basic auth'],
])('it refuses a token given %s, %s', (authorization) => {
  const exposure = buildMockExposure({
    auth: 'token',
    user: null,
    hash: buildCredentialHash('app-token'),
  });

  expect(isCredential(exposure, authorization)).toBeFalse();
});

test('it lets nobody in through a stored hash impd did not write', () => {
  const exposure = buildMockExposure({ auth: 'token', user: null, hash: 'short' });

  expect(isCredential(exposure, 'Bearer short')).toBeFalse();
});

test('it asks a visitor of an imp without auth for nothing', () => {
  const exposure = buildMockExposure({ auth: 'none', user: null, hash: null });

  expect(isCredential(exposure, null)).toBeTrue();
});
