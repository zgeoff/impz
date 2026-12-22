import { expect, test } from 'bun:test';
import { buildMockSlotLease } from './build-mock-slot-lease';
import { buildStubLeaseDrain } from './build-stub-lease-drain';

test('it counts each call', async () => {
  const drain = buildStubLeaseDrain('egress');

  await drain.drain(buildMockSlotLease());
  await drain.drain(buildMockSlotLease());

  expect(drain.calls).toBe(2);
});

test('it keeps the lease of each call', async () => {
  const drain = buildStubLeaseDrain('egress');
  const lease = buildMockSlotLease({ slot: 5 });

  await drain.drain(lease);

  expect(drain.leases).toStrictEqual([lease]);
});

test('it answers a call with what its run returns', async () => {
  const drain = buildStubLeaseDrain('egress', () => Promise.reject(new Error('down')));

  await expect(drain.drain(buildMockSlotLease())).rejects.toThrow('down');
});
