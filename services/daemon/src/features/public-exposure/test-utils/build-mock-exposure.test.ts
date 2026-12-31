import { expect, test } from 'bun:test';
import { buildMockExposure } from './build-mock-exposure';

test('it builds a default exposure', () => {
  expect(buildMockExposure()).toStrictEqual({
    auth: 'basic',
    user: expect.toBeString(),
    hash: expect.toSatisfy((hash: string) => /^[\w\-]{43}$/v.test(hash)),
  });
});

test('it applies overrides on top of the defaults', () => {
  expect(buildMockExposure({ auth: 'token', user: null })).toStrictEqual({
    auth: 'token',
    user: null,
    hash: expect.toSatisfy((hash: string) => /^[\w\-]{43}$/v.test(hash)),
  });
});
