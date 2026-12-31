import { expect, test } from 'bun:test';
import { buildMockHostKey } from '@impz/api/test-utils/build-mock-host-key';
import { buildMockTrustedIssuer } from './build-mock-trusted-issuer';

test('it builds a host whose issuer is the kid of its key', () => {
  const key = buildMockHostKey();

  expect(buildMockTrustedIssuer(key)).toStrictEqual({
    issuer: key.kid,
    kind: 'host',
    name: expect.stringMatching(/^[a-z]{10}$/v),
    keys: [key],
    url: null,
    isGrantsKept: false,
    createdAt: expect.toBeValidDate(),
  });
});

test('it applies overrides on top of the defaults', () => {
  expect(buildMockTrustedIssuer(buildMockHostKey(), { name: 'cobalt' }).name).toBe('cobalt');
});
