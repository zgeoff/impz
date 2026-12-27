import { expect, test } from 'bun:test';
import { buildMockLeaseRecord } from './build-mock-lease-record';

test('it builds a default lease record', () => {
  expect(buildMockLeaseRecord()).toStrictEqual({
    imp_id: expect.toBeString(),
    principal: expect.toStartWith('token:'),
    label: expect.toBeString(),
    display: expect.toBeString(),
    until: null,
    created_at: expect.any(Number),
  });
});

test('it applies overrides on top of the defaults', () => {
  const record = buildMockLeaseRecord({
    imp_id: 'imp-1',
    principal: 'legacy',
    label: 'hold',
    display: 'ci',
    until: 1_800_000_060_000,
    created_at: 1_800_000_000_000,
  });

  expect(record).toStrictEqual({
    imp_id: 'imp-1',
    principal: 'legacy',
    label: 'hold',
    display: 'ci',
    until: 1_800_000_060_000,
    created_at: 1_800_000_000_000,
  });
});
