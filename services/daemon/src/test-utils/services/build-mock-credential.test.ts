import { expect, test } from 'bun:test';
import { buildMockCredential } from './build-mock-credential';

test('it builds a default credential', () => {
  const credential: unknown = buildMockCredential();

  expect(credential).toStrictEqual({
    secret: expect.stringMatching(/^[a-z][a-z0-9-]{2,12}$/u),
    headers: { authorization: expect.stringMatching(/^Bearer [A-Za-z0-9]{24}$/u) },
    origin: expect.stringMatching(/^https:\/\/[^/]+$/u),
    wantsIdentity: false,
    isFiltered: false,
  });
});

test('it applies overrides on top of the defaults', () => {
  const credential: unknown = buildMockCredential({
    secret: 'op',
    origin: 'http://172.17.0.1:18081',
    wantsIdentity: true,
    isFiltered: true,
  });

  expect(credential).toStrictEqual({
    secret: 'op',
    headers: { authorization: expect.stringMatching(/^Bearer /u) },
    origin: 'http://172.17.0.1:18081',
    wantsIdentity: true,
    isFiltered: true,
  });
});
