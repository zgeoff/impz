import { expect, test } from 'bun:test';
import { buildMockLeaseRow } from './build-mock-lease-row';

test('it builds a lease that never ends', () => {
  expect(buildMockLeaseRow()).toStrictEqual({
    impID: expect.any(String),
    principal: expect.toStartWith('token:'),
    label: expect.any(String),
    display: expect.any(String),
    until: null,
    createdAt: expect.any(Number),
  });
});

test('it takes each field it is given', () => {
  const lease = buildMockLeaseRow({ principal: 'token:a', until: 60_000 });

  expect(lease).toMatchObject({ principal: 'token:a', until: 60_000 });
});
