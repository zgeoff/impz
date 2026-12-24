import { expect, test } from 'bun:test';
import * as z from 'zod';
import { LEASE_ERROR_STATUS_MAP } from './lease-error-status-map';
import { LEASE_ERRORS } from './lease-errors';

test('it gives each code of leases its HTTP status', () => {
  expect(LEASE_ERROR_STATUS_MAP).toStrictEqual({ LEASED: 409, LEASE_NOT_HELD: 409 });
});

test('#LEASED carries its message and a data schema', () => {
  const error: unknown = LEASE_ERRORS.LEASED;

  expect(error).toStrictEqual({
    message: 'The imp is leased',
    data: expect.any(z.ZodType),
  });
});

test('#LEASED accepts the leases the caller may see and the count of others', () => {
  const payload = {
    leases: [
      {
        name: 'dev',
        owner: { principal: 'token:ci', display: 'ci', label: 'hold' },
        until: new Date('2026-01-02T03:04:05.000Z'),
      },
    ],
    otherCount: 2,
  } as const;

  const result = LEASE_ERRORS.LEASED.data.safeParse(payload);

  expect(result.data).toStrictEqual(payload);
});

test('#LEASED rejects a lease on a name that is not a name', () => {
  const result = LEASE_ERRORS.LEASED.data.safeParse({
    leases: [
      {
        name: 'Dev',
        owner: { principal: 'token:ci', display: 'ci', label: 'hold' },
        until: new Date('2026-01-02T03:04:05.000Z'),
      },
    ],
    otherCount: 2,
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['leases', 0, 'name'],
    code: 'invalid_format',
  });
});

test('#LEASED rejects a lease end that is not a date', () => {
  const result = LEASE_ERRORS.LEASED.data.safeParse({
    leases: [
      {
        name: 'dev',
        owner: { principal: 'token:ci', display: 'ci', label: 'hold' },
        until: '2026-01-02T03:04:05.000Z',
      },
    ],
    otherCount: 2,
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['leases', 0, 'until'],
    code: 'invalid_type',
  });
});

test('#LEASED rejects a negative count of other leases', () => {
  const result = LEASE_ERRORS.LEASED.data.safeParse({
    leases: [
      {
        name: 'dev',
        owner: { principal: 'token:ci', display: 'ci', label: 'hold' },
        until: new Date('2026-01-02T03:04:05.000Z'),
      },
    ],
    otherCount: -1,
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['otherCount'], code: 'too_small' });
});

test('#LEASE_NOT_HELD carries its message', () => {
  expect(LEASE_ERRORS.LEASE_NOT_HELD).toStrictEqual({
    message: 'The caller holds no such lease',
  });
});
