import { expect, test } from 'bun:test';
import { buildMockTrustedIssuer } from './build-mock-trusted-issuer';

test('it builds a host whose issuer is the kid of its key', () => {
  const issuer = buildMockTrustedIssuer();

  expect(issuer).toStrictEqual({
    issuer: issuer.keys.map((key) => key.kid)[0] ?? '',
    kind: 'host',
    name: expect.stringMatching(/^[a-z]{10}$/v),
    keys: [expect.objectContaining({ kty: 'OKP' })],
    url: null,
    isGrantsKept: false,
    createdAt: expect.toBeValidDate(),
  });
});

test('it applies overrides on top of the defaults', () => {
  expect(buildMockTrustedIssuer({ name: 'cobalt' }).name).toBe('cobalt');
});
