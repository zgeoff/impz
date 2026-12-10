import { expect, test } from 'bun:test';
import { buildMockCredential } from './build-mock-credential';

test('it builds a default credential', () => {
  const credential: unknown = buildMockCredential();

  expect(credential).toStrictEqual({
    secretName: expect.stringMatching(/^[a-z][a-z0-9-]{2,12}$/u),
    header: 'authorization',
    value: expect.stringMatching(/^Bearer [A-Za-z0-9]{24}$/u),
    upstream: null,
    identity: false,
    filter: null,
    oauth: null,
    installation: null,
    probeCurrent: expect.any(Function),
  });
});

test('it builds a credential whose grant is current', async () => {
  const credential = buildMockCredential();

  const isCurrent = await credential.probeCurrent();

  expect(isCurrent).toBe(true);
});

test('it applies overrides on top of the defaults', () => {
  const credential: unknown = buildMockCredential({
    secretName: 'op',
    upstream: 'http://172.17.0.1:18081',
    identity: true,
    filter: { methods: ['GET'] },
    oauth: { refreshedAt: 1000 },
  });

  expect(credential).toStrictEqual({
    secretName: 'op',
    header: 'authorization',
    value: expect.stringMatching(/^Bearer /u),
    upstream: 'http://172.17.0.1:18081',
    identity: true,
    filter: { methods: ['GET'] },
    oauth: { refreshedAt: 1000 },
    installation: null,
    probeCurrent: expect.any(Function),
  });
});
