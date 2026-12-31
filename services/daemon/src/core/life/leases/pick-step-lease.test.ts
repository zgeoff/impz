import { expect, test } from 'bun:test';
import { buildMockSlotLease } from '../../../test-utils/host-net/build-mock-slot-lease';
import { pickStepLease } from './pick-step-lease';

test.each([
  { name: 'the open lease that its ID names', leaseId: 'lease-7', lease: { state: 'open' } },
  { name: 'a claiming lease', leaseId: 'lease-7', lease: { state: 'claiming' } },
  {
    name: 'the lease of the slot and imp when the params name none',
    leaseId: null,
    lease: { state: 'open' },
  },
] as const)('#pickStepLease uses $name', (row) => {
  const lease = buildMockSlotLease({ impId: 'imp-a', slot: 2, leaseId: 'lease-7', ...row.lease });
  const pick = pickStepLease({ impId: 'imp-a', slot: 2, leaseId: row.leaseId }, lease);

  expect(pick).toStrictEqual({ kind: 'use', lease });
});

test.each([
  {
    name: 'the lease is retiring',
    leaseId: 'lease-7',
    lease: { state: 'retiring' },
    detail: 'lease lease-7 of imp imp-a is retiring',
  },
  {
    name: 'another imp holds the lease',
    leaseId: 'lease-7',
    lease: { impId: 'imp-b' },
    detail: 'lease lease-7 is held by imp imp-b at slot 2, not imp imp-a at slot 2',
  },
  {
    name: 'the lease is of another slot',
    leaseId: 'lease-7',
    lease: { slot: 5 },
    detail: 'lease lease-7 is held by imp imp-a at slot 5, not imp imp-a at slot 2',
  },
  {
    name: 'another imp took the slot of params that name no lease',
    leaseId: null,
    lease: { impId: 'imp-b' },
    detail: 'slot 2 is held by imp imp-b at slot 2, not imp imp-a at slot 2',
  },
] as const)('#pickStepLease fails when $name', (row) => {
  const lease = buildMockSlotLease({ impId: 'imp-a', slot: 2, leaseId: 'lease-7', ...row.lease });
  const pick = pickStepLease({ impId: 'imp-a', slot: 2, leaseId: row.leaseId }, lease);

  expect(pick).toStrictEqual({ kind: 'lost', detail: row.detail });
});

test.each([
  { name: 'its ID', leaseId: 'lease-7', detail: 'lease lease-7 of imp imp-a is gone' },
  {
    name: 'its slot, for params that name no lease',
    leaseId: null,
    detail: 'slot 2 of imp imp-a is gone',
  },
] as const)('#pickStepLease fails when no lease has $name', (row) => {
  const pick = pickStepLease({ impId: 'imp-a', slot: 2, leaseId: row.leaseId }, null);

  expect(pick).toStrictEqual({ kind: 'lost', detail: row.detail });
});
