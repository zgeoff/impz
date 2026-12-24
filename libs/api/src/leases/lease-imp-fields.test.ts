import { expect, test } from 'bun:test';
import * as z from 'zod';
import { LEASE_IMP_FIELDS } from './lease-imp-fields';

test('it accepts an imp with its leases', () => {
  const payload = {
    leases: {
      leases: [
        {
          name: 'dev',
          owner: { principal: 'token:1', display: 'laptop', label: 'hold' },
          until: null,
        },
      ],
      otherCount: 0,
    },
  } as const;

  expect(z.object(LEASE_IMP_FIELDS).safeParse(payload).data).toStrictEqual(payload);
});

test('it accepts an imp that says nothing of leases', () => {
  expect(z.object(LEASE_IMP_FIELDS).safeParse({}).data).toStrictEqual({});
});

test('it rejects a negative count of other leases', () => {
  const result = z.object(LEASE_IMP_FIELDS).safeParse({ leases: { leases: [], otherCount: -1 } });

  expect(result.error?.issues).toPartiallyContain({
    path: ['leases', 'otherCount'],
    code: 'too_small',
  });
});
