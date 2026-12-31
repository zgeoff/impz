import { expect, test } from 'bun:test';
import { buildMockSlotLease } from '../../../test-utils/host-net/build-mock-slot-lease';
import { collectWakeLeases } from './collect-wake-leases';

test.each([
  { name: 'its ID names it', leaseId: 'lease-7' },
  { name: 'the wake names no lease and the slot holds it', leaseId: null },
] as const)('#collectWakeLeases returns the open lease of a wake when $name', (row) => {
  const lease = buildMockSlotLease({ impId: 'imp-a', slot: 2, leaseId: 'lease-7' });

  expect(
    collectWakeLeases([{ impId: 'imp-a', slot: 2, leaseId: row.leaseId }], [lease]),
  ).toStrictEqual([lease]);
});

test.each([
  { name: 'no lease exists', leases: [] },
  { name: 'the lease is retiring', leases: [{ state: 'retiring' }] },
  { name: 'the lease is claiming', leases: [{ state: 'claiming' }] },
  { name: 'another imp holds the lease', leases: [{ impId: 'imp-b' }] },
] as const)('#collectWakeLeases leaves out a wake when $name', (row) => {
  const leases = row.leases.map((overrides) =>
    buildMockSlotLease({ impId: 'imp-a', slot: 2, leaseId: 'lease-7', ...overrides }),
  );

  expect(
    collectWakeLeases([{ impId: 'imp-a', slot: 2, leaseId: 'lease-7' }], leases),
  ).toStrictEqual([]);
});
