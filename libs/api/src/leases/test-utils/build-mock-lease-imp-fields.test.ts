import { expect, test } from 'bun:test';
import { buildMockLeaseImpFields } from './build-mock-lease-imp-fields';

test('it builds the lease fields of an imp with no leases', () => {
  expect(buildMockLeaseImpFields()).toStrictEqual({ leases: { leases: [], otherCount: 0 } });
});
