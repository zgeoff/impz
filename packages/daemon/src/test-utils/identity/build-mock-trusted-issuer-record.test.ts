import { expect, test } from 'bun:test';
import { buildMockTrustedIssuerRecord } from './build-mock-trusted-issuer-record';

test('it builds a host whose issuer is the kid of its key', () => {
  const record = buildMockTrustedIssuerRecord();

  expect(record).toStrictEqual({
    issuer: record.keys.map((key) => key.kid)[0] ?? '',
    kind: 'host',
    name: expect.stringMatching(/^[a-z]{10}$/v),
    keys: [expect.objectContaining({ kty: 'OKP' })],
    url: null,
    isGrantsKept: false,
    createdAt: expect.toBeValidDate(),
  });
});

test('it applies overrides on top of the defaults', () => {
  expect(buildMockTrustedIssuerRecord({ name: 'cobalt' }).name).toBe('cobalt');
});
